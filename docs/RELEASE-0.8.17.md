# 0.8.17

- After a removal Chrome keeps an empty record under the same ID until it quits. It no longer counts as an installed
  extension: the removal is reported as done, and the same extension can be installed again at once. Before, the removal
  ended with `NATIVE_UNINSTALL_NOT_OBSERVED`, and installing BezBrowser's own extension was refused with
  `EXTENSION_ALREADY_INSTALLED`.
- `bootstrap` from a package without connection settings, such as the published one, answers `INVALID_BOOTSTRAP` instead
  of a bare `ENOENT`. Pass the extension folder of the installed release.
- On a Mac with Swift 6.2 every install, update and removal in the open Chrome stopped with `The native Chrome step
  received invalid arguments`: that Swift gives a script its interpreter's own arguments as well. They are now skipped.
