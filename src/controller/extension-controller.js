const vscode = require('vscode');
const path = require('path');
const { VIEW_ID } = require('../constants');
const { currentSortDescription, sortOptionItems } = require('../utils/sort');
const { fileName } = require('../utils/path');
const { GroupItem, FileFavorite, FolderFavorite, isGroup, itemSort } = require('../models');
const { FavoritesStore } = require('../store/favorites-store');
const { FavoritesProvider } = require('../provider/favorites-provider');
const { FavoritesDragAndDropController } = require('../provider/favorites-dnd-controller');

const ROOT_GROUP = new GroupItem('-- root');

// Normalizes a path for duplicate detection (case-insensitive on Windows).
function pathKey(fsPath) {
  const normalized = path.normalize(fsPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

// Labels of the parent groups of a group, outermost first (for example "Work / Reports").
function groupPath(group) {
  const parents = [];
  for (let current = group.parent; isGroup(current); current = current.parent) {
    parents.unshift(current.label);
  }
  return parents.length ? parents.join(' / ') : undefined;
}

// Lists up to three names, then "and N more".
function formatNames(names, max = 3) {
  const shown = names.slice(0, max).join(', ');
  return names.length > max ? `${shown} and ${names.length - max} more` : shown;
}

class ExtensionController {
  constructor(context) {
    this._provider = undefined;
    this._store = FavoritesStore.fromContext(context, () => this.refreshView(undefined));
    this._provider = new FavoritesProvider(this._store);
    this._treeView = vscode.window.createTreeView(VIEW_ID, {
      treeDataProvider: this._provider,
      dragAndDropController: new FavoritesDragAndDropController(this),
      canSelectMany: false,
    });

    this._lastResourceOpen = { resourcePath: undefined, openedAt: 0 };
    
    // Approximate double-click window used by this extension.
    // VS Code does not expose the OS/Workbench double-click threshold for TreeItems.
    this._resourceDoubleClickThresholdMs = 500;

    this.registerCommands(context);

    context.subscriptions.push(
      vscode.workspace.onDidSaveTextDocument(doc => {
        if (doc.uri.fsPath === this._store.storeUri.fsPath) {
          this.reloadFavorites();
        }
      })
    );

    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration(event => {
        if (
          event.affectsConfiguration('favFolderTree.sortMode') ||
          event.affectsConfiguration('favFolderTree.sortDirection')
        ) {
          this.refreshView(undefined);
        }
      })
    );
  }


  refreshView(item) {
    if (this._provider) {
      this._provider.refresh(item);
    }
  }

  selectedTreeItem() {
    return this._treeView?.selection?.[0];
  }

  resolveCommandTarget(target) {
    return target ?? this.selectedTreeItem();
  }

  getTreeDragDenialReason(item) {
    if (!item) {
      return 'Nothing to drag.';
    }

    if (item instanceof FolderFavorite && (item.dynamic || item.parent instanceof FolderFavorite)) {
      return 'Items inside favorite folders cannot be moved with drag and drop.';
    }

    if (item instanceof FileFavorite && (item.dynamic || item.parent instanceof FolderFavorite)) {
      return 'Items inside favorite folders cannot be moved with drag and drop.';
    }

    if (!isGroup(item) && !(item instanceof FileFavorite) && !(item instanceof FolderFavorite)) {
      return 'This item cannot be moved with drag and drop.';
    }

    return undefined;
  }

  isTreeDragEnabled(item) {
    return !this.getTreeDragDenialReason(item);
  }

  resolveTreeDropContainer(target) {
    if (!target) {
      return { kind: 'root' };
    }

    if (target instanceof FileFavorite || target instanceof FolderFavorite) {
      if (target.dynamic || target.parent instanceof FolderFavorite) {
        return undefined;
      }

      if (isGroup(target.parent)) {
        return { kind: 'group', group: target.parent };
      }

      if (!target.parent) {
        return { kind: 'root' };
      }

      return undefined;
    }

    if (isGroup(target)) {
      return { kind: 'group', group: target };
    }

    return undefined;
  }


  validateTreeDrop(item, target) {
    const dragDenial = this.getTreeDragDenialReason(item);
    if (dragDenial) {
      return { allowed: false, message: dragDenial };
    }

    if (target instanceof FolderFavorite || (target && target.parent instanceof FolderFavorite)) {
      return {
        allowed: false,
        message: 'Drop onto a group or onto the empty area of the view. Favorite folders cannot be used as drag-and-drop targets.',
      };
    }

    const dropContainer = this.resolveTreeDropContainer(target);
    if (!dropContainer) {
      return {
        allowed: false,
        message: 'Drop onto a group or onto the empty area of the view to move the item to the root.',
      };
    }

    if (dropContainer.kind === 'group') {
      const targetGroup = dropContainer.group;
      if (item === targetGroup || this.isSameOrDescendantGroup(item, targetGroup)) {
        return {
          allowed: false,
          message: 'A group cannot be moved into itself or into one of its child groups.',
        };
      }

      if (item.parent === targetGroup) {
        return {
          allowed: false,
          message: `"${item.label}" is already in "${targetGroup.label}".`,
        };
      }
    } else if (!item.parent) {
      return {
        allowed: false,
        message: `"${item.label}" is already in the root.`,
      };
    }

    return { allowed: true, dropContainer };
  }

  isSameOrDescendantGroup(group, targetGroup) {
    if (!isGroup(group) || !isGroup(targetGroup)) {
      return false;
    }

    let current = targetGroup;
    while (current) {
      if (current === group) {
        return true;
      }
      current = current.parent;
    }

    return false;
  }

  removeTreeItemFromCurrentContainer(item) {
    if (isGroup(item.parent)) {
      item.parent.removeChild(item);
      return;
    }

    this._store.removeFromRoot(item);
    item.parent = undefined;
  }

  async handleTreeDrop(item, target) {
    const validation = this.validateTreeDrop(item, target);
    if (!validation.allowed) {
      return validation;
    }

    const { dropContainer } = validation;

    if (dropContainer.kind === 'group') {
      const targetGroup = dropContainer.group;
      this.removeTreeItemFromCurrentContainer(item);
      targetGroup.addChild(item);
    } else {
      this.removeTreeItemFromCurrentContainer(item);
      this._store.addToRoot(item);
    }

    await this._store.update();
    this.refreshView(undefined);
    await this._treeView.reveal(item, { select: true, focus: true });
    return { allowed: true };
  }

  async addToFavorites(uri, kind, toGroup = false) {
    let item;
    switch (kind) {
      case 'folder':
        item = await this.createFolder(uri);
        break;
      default:
        item = await this.createFavorite(uri);
        break;
    }

    if (!item) {
      return;
    }

    if (toGroup) {
      const group = this.normalizeGroupTarget(await this.promptGroupSelection(false));
      if (!group) {
        return;
      }
      group.addChild(item);
      await this._store.update();
      this.refreshView(group);
      this._treeView.reveal(item);
      return;
    }

    await this._store.add(item);
    this.refreshView(undefined);
    this._treeView.reveal(item, { select: true, focus: true });
  }

  async addToTargetGroup(target, kind) {
    const group = this.normalizeGroupTarget(this.resolveCommandTarget(target));
    if (!group) {
      vscode.window.showInformationMessage('Select a FavFiles group first.');
      return;
    }

    let item;
    switch (kind) {
      case 'folder':
        item = await this.createFolder(undefined);
        break;
      default:
        item = await this.createFavorite(undefined);
        break;
    }

    if (!item) {
      return;
    }

    group.addChild(item);
    await this._store.update();
    this.refreshView(group);
    this._treeView.reveal(item, { select: true, focus: true });
  }

  async createFavorite(uri) {
    const fsPath = this.selectedElementPath(uri);
    if (!fsPath) {
      return undefined;
    }

    const label = await vscode.window.showInputBox({
      prompt: 'Name of your new favorite (as shown in the FavFiles view)',
      value: fileName(fsPath),
    });

    if (!label) {
      return undefined;
    }

    return new FileFavorite(label, fsPath, false);
  }

  currentSelectedGroup() {
    return this.normalizeGroupTarget(this.selectedTreeItem());
  }

  async addToFavFilesActiveFile(uri) {
    const item = await this.createFavorite(uri);
    if (!item) {
      return;
    }

    const group = this.normalizeGroupTarget(await this.promptGroupSelection(true, this.currentSelectedGroup()));
    if (!group) {
      return;
    }

    await this.addItemsToGroup([item], group);
    this.refreshView(undefined);
    this._treeView.reveal(item, { select: true, focus: true });
  }

  /**
   * Adds items to a group, or to the top level when group is ROOT_GROUP,
   * and persists the store once.
   */
  async addItemsToGroup(items, group) {
    if (!items.length) {
      return;
    }

    if (group === ROOT_GROUP) {
      await this._store.add(...items);
      return;
    }

    items.forEach(item => group.addChild(item));
    await this._store.update();
  }

  async pickFavoriteFile() {
    const picks = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      title: 'Please select the file to add to your favorites',
    });

    if (picks && picks[0]) {
      await this.addToFavorites(picks[0], 'file', false);
    }
  }

  async promptFolderFilter(initialValue = '*') {
    return vscode.window.showInputBox({
      prompt: 'File filter for this favorite folder (wildcards supported, e.g. *.pdf; default is *)',
      value: initialValue,
      validateInput: value => {
        if (!value || !value.trim()) {
          return 'Enter a filter pattern such as * or *.pdf';
        }
        return undefined;
      },
    });
  }

  async createFolder(uri) {
    let fsPath = this.selectedElementPath(uri);

    if (!fsPath || !uri) {
      const picks = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        title: 'Please select the folder to add to your favorites',
      });

      if (!picks) {
        return undefined;
      }

      fsPath = picks[0].fsPath;
    }

    const filter = await this.promptFolderFilter('*');

    if (filter === undefined) {
      return undefined;
    }

    const label = await vscode.window.showInputBox({
      prompt: 'Name of your new favorite (as shown in the FavFiles view)',
      value: fileName(fsPath),
    });

    if (!label) {
      return undefined;
    }

    return new FolderFavorite(label, fsPath, false, filter);
  }

  async changeFolderFilter(target) {
    const folder = this.normalizeFolderTarget(this.resolveCommandTarget(target));
    if (!(folder instanceof FolderFavorite) || folder.dynamic) {
      vscode.window.showInformationMessage('Select a favorite folder first.');
      return;
    }

    const filter = await this.promptFolderFilter(folder.filter || '*');
    if (filter === undefined) {
      return;
    }

    folder.filter = filter;
    await this._store.update();
    this.refreshView(folder);
    this._treeView.reveal(folder, { select: true, focus: true, expand: false });
  }

  editFavorites() {
    vscode.window.showTextDocument(this._store.storeUri, { preview: false, preserveFocus: false });
    vscode.window.showWarningMessage(
      'Please be careful when manually editing your favorites, this might prevent the extension from working properly',
      'Understood'
    );
  }

  async reloadFavorites() {
    try {
      await this._store.refresh();
      this.refreshView(undefined);
    } catch (err) {
      vscode.window.showErrorMessage(err.message, 'Ok');
    }
  }

  async openFavorite() {
    const items = this._store.favorites();
    const selected = await vscode.window.showQuickPick(items.map(item => item.quickPick()));
    if (!selected) {
      return;
    }

    const item = selected.item;
    if (item instanceof FileFavorite) {
      item.activate();
    } else if (item instanceof FolderFavorite) {
      await this._treeView.reveal(item, { select: true, focus: true, expand: false });
      vscode.window.showInformationMessage('Favorite folders are browsed from the tree.');
    }
  }

  async openGroup(group) {
    group = this.normalizeGroupTarget(group ?? this.selectedTreeItem()) ?? group;

    if (!group) {
      group = await this.promptGroupSelection(false);
    }

    if (!isGroup(group)) {
      return;
    }

    await group.activate();
  }

  normalizeGroupTarget(target) {
    if (isGroup(target)) {
      return target;
    }

    if (target && isGroup(target.parent)) {
      return target.parent;
    }

    return undefined;
  }

  /**
   * Adds files and folders dropped from the Explorer or from editor tabs.
   * Folders become FolderFavorite items. Paths that no longer exist, items
   * already present in the target, and unsupported entries are skipped and
   * reported in a single message at the end.
   */
  async dropExternalFiles(target, fsPaths, unsupportedCount = 0) {
    fsPaths = (fsPaths || []).filter(Boolean);
    if (!fsPaths.length && !unsupportedCount) {
      return;
    }

    const group = this.normalizeGroupTarget(target) ?? ROOT_GROUP;
    const isRoot = group === ROOT_GROUP;
    const where = isRoot ? 'the top level' : `group "${group.label}"`;

    const siblings = isRoot ? this._store.root() : group.children;
    const existing = new Set(
      siblings.filter(item => !isGroup(item) && item.resourcePath).map(item => pathKey(item.resourcePath))
    );

    const items = [];
    const duplicates = [];
    const missing = [];

    for (const fsPath of fsPaths) {
      const label = fileName(fsPath);
      const key = pathKey(fsPath);
      if (existing.has(key)) {
        duplicates.push(label);
        continue;
      }

      let isDir;
      try {
        const stat = await vscode.workspace.fs.stat(vscode.Uri.file(fsPath));
        isDir = Boolean(stat.type & vscode.FileType.Directory);
      } catch (err) {
        // The path no longer exists or cannot be read: report it instead of creating a broken favorite.
        missing.push(label);
        continue;
      }

      existing.add(key);
      items.push(isDir ? new FolderFavorite(label, fsPath, false) : new FileFavorite(label, fsPath, false));
    }

    await this.addItemsToGroup(items, group);
    if (items.length) {
      this.refreshView(undefined);
    }

    const skipped = [];
    if (duplicates.length) {
      skipped.push(`${duplicates.length} already in ${where} (${formatNames(duplicates)})`);
    }
    if (missing.length) {
      skipped.push(`${missing.length} not found (${formatNames(missing)})`);
    }
    if (unsupportedCount) {
      skipped.push(`${unsupportedCount} not a local file or folder`);
    }

    if (!skipped.length) {
      vscode.window.showInformationMessage(`Added ${items.length} item(s) to ${where}.`);
      return;
    }

    const head = items.length
      ? `Added ${items.length} item(s) to ${where}.`
      : `Nothing added to ${where}.`;
    vscode.window.showWarningMessage(`${head} Skipped ${skipped.join('; ')}.`);
  }

  normalizeFolderTarget(target) {
    if (target instanceof FolderFavorite) {
      return target;
    }

    if (target && target.parent instanceof FolderFavorite) {
      return target.parent;
    }

    return undefined;
  }

  async openFolder(folder) {
    folder = this.normalizeFolderTarget(folder ?? this.selectedTreeItem()) ?? folder;

    if (!folder) {
      folder = await this.promptFolderSelection();
    }

    if (!(folder instanceof FolderFavorite)) {
      return;
    }

    await folder.activate();
  }

  async refreshFolder(target) {
    target = this.resolveCommandTarget(target);
    if (!target) {
      this.refreshView(undefined);
      return;
    }

    if (target.parent instanceof FolderFavorite) {
      this.refreshView(target.parent);
      return;
    }

    const folder = this.normalizeFolderTarget(target);
    if (folder instanceof FolderFavorite) {
      this.refreshView(folder);
      return;
    }

    this.refreshView(target);
  }

  async refreshAllFolders() {
    this.refreshView(undefined);
  }

  async createGroup(targetGroup) {
    targetGroup = this.resolveCommandTarget(targetGroup);

    const label = await vscode.window.showInputBox({
      prompt: 'Name of your new group (as shown in the FavFiles view):',
      value: 'New group',
    });

    if (!label) {
      return;
    }

    const resolvedTargetGroup = this.normalizeGroupTarget(targetGroup);
    const group = new GroupItem(label);

    if (resolvedTargetGroup) {
      resolvedTargetGroup.addChild(group);
      await this._store.update();
    } else {
      await this._store.add(group);
    }

    this.refreshView(undefined);
    this._treeView.reveal(group);
  }

  async removeFavorite(item) {
    item = this.resolveCommandTarget(item);
    if (!item) {
      vscode.window.showInformationMessage('Select a FavFiles item first.');
      return;
    }

    const answer = await vscode.window.showWarningMessage(`Remove '${item.label}' from your favorites?`, 'Yes', 'No');
    if (answer === 'Yes') {
      await this._store.delete(item);
      this.refreshView(undefined);
    }
  }

  async openInNewWindow(item) {
    item = this.resolveCommandTarget(item);
    if (!item) {
      vscode.window.showInformationMessage('Select a favorite file or folder first.');
      return;
    }

    let uri;
    if (item instanceof FolderFavorite) {
      uri = item.resourceUri;
    } else if (item instanceof FileFavorite) {
      uri = vscode.Uri.file(path.dirname(item.resourcePath));
    }

    if (uri) {
      await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
    }
  }

  async moveFavorite(item) {
    item = this.resolveCommandTarget(item);
    if (!item) {
      vscode.window.showInformationMessage('Select a FavFiles item first.');
      return;
    }

    const currentContainer = isGroup(item.parent) ? item.parent : ROOT_GROUP;

    // A group is never offered as a destination for itself or for its own subgroups.
    const picked = await this.promptGroupSelectionExcluding(
      true,
      undefined,
      {
        excludedSubtree: isGroup(item) ? item : undefined,
        emptyMessage: `There is no other group to move "${item.label}" to.`,
      },
      currentContainer
    );

    // Cancelled, or nothing to choose from: leave the item where it is.
    const group = this.normalizeGroupTarget(picked);
    if (!group || group === currentContainer) {
      return;
    }

    if (this.isSameOrDescendantGroup(item, group)) {
      vscode.window.showWarningMessage('A group cannot be moved into itself or into one of its child groups.');
      return;
    }

    this.removeTreeItemFromCurrentContainer(item);
    if (group === ROOT_GROUP) {
      this._store.addToRoot(item);
    } else {
      group.addChild(item);
    }

    await this._store.update();
    this.refreshView(undefined);
    this._treeView.reveal(item);
  }

  async renameFavorite(item) {
    item = this.resolveCommandTarget(item);
    if (!item) {
      vscode.window.showInformationMessage('Select a FavFiles item first.');
      return;
    }

    const label = await vscode.window.showInputBox({
      prompt: 'Rename to',
      value: item.label,
    });

    if (!label) {
      return;
    }

    item.label = label;
    await this._store.update();
    this.refreshView(item);
    this._treeView.reveal(item);
  }

  async openResource(item) {
    item = this.resolveCommandTarget(item);
    if (!item) {
      vscode.window.showInformationMessage('Select a favorite file first.');
      return;
    }

    if (!(item instanceof FileFavorite)) {
      await item.activate();
      return;
    }

    const now = Date.now();
    const isSameResource = this._lastResourceOpen.resourcePath === item.resourcePath;
    const elapsed = now - this._lastResourceOpen.openedAt;
    const isDoubleClick = isSameResource && elapsed <= this._resourceDoubleClickThresholdMs;

    this._lastResourceOpen = isDoubleClick
      ? { resourcePath: undefined, openedAt: 0 }
      : { resourcePath: item.resourcePath, openedAt: now };

    await item.activate({ preview: !isDoubleClick });
  }

  async selectSortMode() {
    const items = sortOptionItems().map(option => ({
      label: option.label,
      description: option.description,
      detail: undefined,
      option,
    }));

    const config = vscode.workspace.getConfiguration('favFolderTree');
    const currentMode = config.get('sortMode', 'foldersAbove');
    const currentDirection = config.get('sortDirection', 'asc');

    items.forEach(item => {
      if (item.option.mode === currentMode && item.option.direction === currentDirection) {
        item.detail = 'Current';
      }
    });

    const selected = await vscode.window.showQuickPick(items, {
      placeHolder: `Sort favorites (${currentSortDescription()})`,
      title: 'Sort favorites',
      matchOnDescription: true,
      ignoreFocusOut: false,
    });

    if (!selected) {
      return;
    }

    await config.update('sortMode', selected.option.mode, vscode.ConfigurationTarget.Global);
    await config.update('sortDirection', selected.option.direction, vscode.ConfigurationTarget.Global);
  }

  registerCommands(context) {
    const reg = (id, fn) => {
      context.subscriptions.push(vscode.commands.registerCommand(id, fn, this));
    };

    reg('favFolderTree.menu.favoriteActiveFile', uri => this.addToFavorites(uri, 'file', false));
    reg('favFolderTree.menu.favoriteActiveFolder', uri => this.addToFavorites(uri, 'folder', false));
    reg('favFolderTree.menu.favoriteActiveFileToGroup', uri => this.addToFavorites(uri, 'file', true));
    reg('favFolderTree.menu.addToFavFiles', uri => this.addToFavFilesActiveFile(uri));
    reg('favFolderTree.menu.favoriteActiveFolderToGroup', uri => this.addToFavorites(uri, 'folder', true));

    reg('favFolderTree.palette.favoriteFile', this.pickFavoriteFile);
    reg('favFolderTree.palette.favoriteActiveFile', uri => this.addToFavorites(uri, 'file', false));
    reg('favFolderTree.palette.favoriteActiveFileToGroup', uri => this.addToFavorites(uri, 'file', true));
    reg('favFolderTree.palette.favoriteFolder', () => this.addToFavorites(undefined, 'folder', false));

    reg('favFolderTree.view.search', async () => {
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      await vscode.commands.executeCommand('list.find');
      const mode = vscode.workspace.getConfiguration('workbench.list').get('defaultFindMode');
      if (mode !== 'filter') {
        vscode.commands.executeCommand('list.toggleFindMode');
      }
    });

    reg('favFolderTree.palette.edit', this.editFavorites);
    reg('favFolderTree.palette.reload', this.reloadFavorites);
    reg('favFolderTree.palette.openFavorite', this.openFavorite);
    reg('favFolderTree.palette.createGroup', () => this.createGroup(undefined));
    reg('favFolderTree.palette.openGroup', this.openGroup);
    reg('favFolderTree.palette.openFolder', this.openFolder);

    reg('favFolderTree.view.createGroup', () => this.createGroup(undefined));
    reg('favFolderTree.view.refreshAllFolders', this.refreshAllFolders);
    reg('favFolderTree.view.sortMenu', this.selectSortMode);
    reg('favFolderTree.view.editFavorites', this.editFavorites);

    reg('favFolderTree.context.removeFavorite', this.removeFavorite);
    reg('favFolderTree.context.renameFavorite', this.renameFavorite);
    reg('favFolderTree.context.changeFolderFilter', this.changeFolderFilter);
    reg('favFolderTree.context.moveFavorite', this.moveFavorite);
    reg('favFolderTree.context.openGroup', this.openGroup);
    reg('favFolderTree.context.openFolder', this.openFolder);
    reg('favFolderTree.context.refreshFolder', this.refreshFolder);
    reg('favFolderTree.context.favoriteFolder', target => this.addToTargetGroup(target, 'folder'));
    reg('favFolderTree.context.createGroup', this.createGroup);
    reg('favFolderTree.context.openResource', this.openResource);
    reg('favFolderTree.context.openInNewWindow', this.openInNewWindow);
  }

  selectedElementPath(uri) {
    if (uri && uri.fsPath) {
      return uri.fsPath;
    }
    return vscode.window.activeTextEditor ? vscode.window.activeTextEditor.document.uri.fsPath : undefined;
  }

  async promptFolderSelection() {
    const folders = this._store.favorites().filter(item => item instanceof FolderFavorite);
    if (!folders || folders.length === 0) {
      vscode.window.showWarningMessage('No favorite folders found, please add a folder first');
      return undefined;
    }

    const picks = folders.map(folder => ({
      label: folder.label,
      description: folder.resourcePath,
      item: folder,
    }));

    const selected = await vscode.window.showQuickPick(picks, {
      placeHolder: 'Please select a favorite folder',
      matchOnDescription: true,
    });

    return selected ? selected.item : undefined;
  }

  async promptGroupSelection(includeRoot, defaultItem, ...ignore) {
    return this.promptGroupSelectionExcluding(includeRoot, defaultItem, {}, ...ignore);
  }

  /**
   * Same as promptGroupSelection, with extra options:
   * - excludedSubtree: a group that is left out of the list together with all of its subgroups.
   * - emptyMessage: warning shown when there is nothing to choose from.
   * Groups in ignore are hidden, but their subgroups are still listed.
   */
  async promptGroupSelectionExcluding(includeRoot, defaultItem, options = {}, ...ignore) {
    const { excludedSubtree, emptyMessage } = options;
    const entries = [];

    const walk = (group, depth) => {
      if (excludedSubtree && group === excludedSubtree) {
        return;
      }
      const ignored = ignore.find(item => item === group);
      if (ignored) {
        group.children.filter(isGroup).sort(itemSort).forEach(child => walk(child, depth));
        return;
      }
      entries.push({ item: group, depth });
      group.children.filter(isGroup).sort(itemSort).forEach(child => walk(child, depth + 1));
    };

    // The root is skipped when it is in the ignore list (for example, when moving an item that is already at the top level).
    if (includeRoot && !ignore.includes(ROOT_GROUP)) {
      entries.push({ item: ROOT_GROUP, depth: 0 });
    }
    this._store.rootGroups().sort(itemSort).forEach(group => walk(group, 0));

    if (!entries.length) {
      vscode.window.showWarningMessage(emptyMessage || 'No favorite groups found, please define a group first');
      return undefined;
    }

    const indent = depth => (depth > 0 ? '  '.repeat(depth) + '↳ ' : '');
    const picks = entries.map(entry => ({
      label: entry.item === ROOT_GROUP
        ? 'Top level (root)'
        : indent(entry.depth) + entry.item.label,
      // The path of parent groups tells nested groups apart, also when a parent is hidden from the list.
      description: entry.item === ROOT_GROUP ? undefined : groupPath(entry.item),
      item: entry.item,
    }));

    const defaultGroup = defaultItem ?? this.currentSelectedGroup();
    const activeItem = picks.find(pick => pick.item === defaultGroup)
      || (includeRoot ? picks.find(pick => pick.item === ROOT_GROUP) : undefined);

    const selected = await this.showQuickPickWithActive(picks, activeItem, {
      placeholder: 'Please select a favorites group (nested groups are indented)',
      matchOnDescription: true,
    });

    return selected ? selected.item : undefined;
  }

  /**
   * showQuickPick has no option to preselect an item, so this uses
   * createQuickPick to start with activeItem highlighted.
   */
  showQuickPickWithActive(picks, activeItem, options = {}) {
    return new Promise(resolve => {
      const quickPick = vscode.window.createQuickPick();
      quickPick.items = picks;
      quickPick.placeholder = options.placeholder;
      quickPick.matchOnDescription = Boolean(options.matchOnDescription);
      if (activeItem) {
        quickPick.activeItems = [activeItem];
      }

      let accepted;
      quickPick.onDidAccept(() => {
        accepted = quickPick.selectedItems[0] ?? quickPick.activeItems[0];
        quickPick.hide();
      });
      quickPick.onDidHide(() => {
        quickPick.dispose();
        resolve(accepted);
      });
      quickPick.show();
    });
  }
}

module.exports = {
  ExtensionController,
};
