## 1.1.1

- Fixed: cancelling the **Move** command (for example, pressing Esc in the group picker) no longer moves the item to the top level. The item now stays where it was.
- Fixed: when moving a group, the group itself and its subgroups are no longer offered as destinations. Choosing one of them could make the group disappear from the tree together with its favorites.
- Moving an item now saves the favorites file once, after the move is complete.
- The group picker now shows the parent groups next to each nested group (for example, `Q4` with `Work / Reports`), so groups with the same name in different places can be told apart. You can also type a parent group name to filter the list.
- When there is nowhere else to move an item, the **Move** command now says so, instead of reporting that no groups exist.

## 1.1.0

- Added an **Add to FavFiles** command to the Explorer context menu, the editor context menu, and the editor tab context menu, so the current file can be favorited without leaving the editor. The group picker opens with the group selected in the FavFiles tree already highlighted.
- Added drag and drop into the FavFiles tree: files and folders can be dropped from the Explorer, and editor tabs can be dropped as well. Dropped folders are added as folder favorites.
- Dropped items that are already in the target group, paths that no longer exist, and entries that are not local files or folders are skipped, and a single message reports what was added and what was skipped.
- The group picker now shows nested groups with indentation, so you can target the exact group when adding or moving items.

## 1.0.6

- Match VS Code Explorer behavior in the FavFiles tree: single-click opens files in preview mode, while double-click opens them in a permanent editor tab.

## 1.0.5

- TreeView and icons improved.

## 1.0.4

- TreeView alignment improved.
- Minor adjustments.

## 1.0.3

- Added support for changing the file filter of a favorite folder after creation
- Improved the commands palette for FavFiles
- Improved the README documentation

## 1.0.2

- Added missing information for all files and folders

## 1.0.1

- Improved the README documentation

## 1.0.0

- Initial release

