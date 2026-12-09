.. _folder-kvstore:

Local folder
============

The local folder key-value store is a :ref:`root key-value store<root-kvstores>`
for reading data from a directory on the user's computer, including directories
on a mounted network file server, through the browser's `File System Access API
<https://developer.mozilla.org/en-US/docs/Web/API/Window/showDirectoryPicker>`__.
No web server is needed for the data itself.

URL syntax
----------

- :file:`folder://{folder-name}/{path}`

:file:`{folder-name}` identifies a directory that the user has opened in this
browser, normally the directory's own name (e.g. :file:`folder://MyShare/` for a
directory named :file:`MyShare`).

Opening folders
---------------

Folders are opened from the *Dataset browser* panel (folder icon in the top bar)
with :guilabel:`Open local folder…`. The browser remembers opened folders; on a
later visit, click the folder to grant read access again (Chrome skips this step
if the user chose *Allow on every visit*).

Sharing
-------

Because folders are identified by name, a viewer URL that uses
:file:`folder://` sources can be shared with anyone who can access the same
directory, for example on a lab file server. When the recipient opens the link,
Neuroglancer asks them to open the folder named in the URL; the layers start
loading as soon as they do. The chosen directory does not need to have the same
name: it is used for whatever name the link refers to.

Requirements
------------

- A Chromium-based browser (Chrome or Edge). Other browsers do not support
  choosing directories.
- The Neuroglancer client must be served from a secure origin
  (:file:`https://` or :file:`http://localhost`). It cannot be opened directly
  as a :file:`file://` page.

Capabilities
------------

.. list-table:: Supported capabilities

   * - :ref:`kvstore-byte-range-reads`
     - Supported.
   * - :ref:`kvstore-listing`
     - Supported.
