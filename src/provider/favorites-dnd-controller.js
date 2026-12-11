const vscode = require('vscode');
const path = require('path');

const FAVORITES_TREE_MIME = 'application/vnd.code.tree.fav-folder-tree-favorites';
const EXPLORER_TREE_MIME = 'application/vnd.code.tree.explorer';
const URI_LIST_MIME = 'text/uri-list';

class FavoritesDragAndDropController {
  constructor(controller) {
    this._controller = controller;
    this.dragMimeTypes = [FAVORITES_TREE_MIME];
    this.dropMimeTypes = [FAVORITES_TREE_MIME, EXPLORER_TREE_MIME, URI_LIST_MIME];
  }

  async handleDrag(source, dataTransfer) {
    const deniedItem = source.find(item => !this._controller.isTreeDragEnabled(item));
    if (deniedItem) {
      const message = this._controller.getTreeDragDenialReason(deniedItem);
      if (message) {
        vscode.window.showWarningMessage(message);
      }
      return;
    }

    const items = source.filter(item => this._controller.isTreeDragEnabled(item));
    if (!items.length) {
      return;
    }

    dataTransfer.set(FAVORITES_TREE_MIME, new vscode.DataTransferItem(items));
  }

  async handleDrop(target, dataTransfer) {
    // 1) internal tree drag (reorder / move within FavFiles)
    const internal = dataTransfer.get(FAVORITES_TREE_MIME);
    if (internal && Array.isArray(internal.value) && internal.value.length) {
      let firstMessage;
      let moved = 0;

      for (const item of internal.value) {
        const result = await this._controller.handleTreeDrop(item, target);
        if (result && result.allowed) {
          moved += 1;
        } else if (!firstMessage && result && result.message) {
          firstMessage = result.message;
        }
      }

      if (!moved && firstMessage) {
        vscode.window.showWarningMessage(firstMessage);
      }
      return;
    }

    // 2) external drop: file from Explorer, or tab dragged from the editor
    const { paths, unsupported } = await this.extractExternalPaths(dataTransfer);
    if (paths.length || unsupported) {
      await this._controller.dropExternalFiles(target, paths, unsupported);
    }
  }

  /**
   * Reads the dropped resources. The Explorer payload is preferred; text/uri-list
   * is only used when the Explorer payload is absent or unreadable, so the same
   * items are never counted twice. Returns local paths plus the number of
   * entries that are not local files or folders.
   */
  async extractExternalPaths(dataTransfer) {
    const result = { paths: [], unsupported: 0 };

    const collect = values => {
      for (const value of values) {
        const fsPath = this.toFsPath(value);
        if (fsPath) {
          result.paths.push(fsPath);
        } else {
          result.unsupported += 1;
        }
      }
    };

    const explorerItem = dataTransfer.get(EXPLORER_TREE_MIME);
    if (explorerItem) {
      try {
        const parsed = JSON.parse(await explorerItem.asString());
        const resources = parsed && parsed.resources;
        if (Array.isArray(resources) && resources.length) {
          collect(resources);
          return result;
        }
      } catch (err) {
        // Unreadable Explorer payload: fall back to text/uri-list below.
      }
    }

    const uriListItem = dataTransfer.get(URI_LIST_MIME);
    if (uriListItem) {
      try {
        const raw = await uriListItem.asString();
        const lines = raw
          .split(/\r?\n/)
          .map(line => line.trim())
          .filter(line => line && !line.startsWith('#'));
        collect(lines);
      } catch (err) {
        // Unreadable uri-list: nothing usable was dropped, so there is nothing to add or report.
      }
    }

    return result;
  }

  /**
   * Converts a dropped value to a local file system path. Only file:// URIs,
   * Uri-like objects with the file scheme, and absolute paths are accepted.
   */
  toFsPath(value) {
    if (!value) {
      return undefined;
    }

    if (typeof value === 'string') {
      if (value.includes('://')) {
        try {
          const uri = vscode.Uri.parse(value, true);
          return uri.scheme === 'file' ? uri.fsPath : undefined;
        } catch (err) {
          // Not a valid URI.
          return undefined;
        }
      }
      return path.isAbsolute(value) ? value : undefined;
    }

    if (value.fsPath && (!value.scheme || value.scheme === 'file')) {
      return value.fsPath;
    }
    return undefined;
  }
}

module.exports = {
  FavoritesDragAndDropController,
};
