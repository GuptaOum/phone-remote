import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:file_picker/file_picker.dart';
import 'package:open_file/open_file.dart';
import 'package:permission_handler/permission_handler.dart';
import '../services/file_service.dart';

class FilesScreen extends StatelessWidget {
  final FileService fileService;
  const FilesScreen({super.key, required this.fileService});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: const Color(0xFF0E0D0B),
      appBar: AppBar(
        backgroundColor: const Color(0xFF171613),
        title: const Text('Files'),
      ),
      body: _StorageGate(
        fileService: fileService,
        child: _FileList(fileService: fileService),
      ),
    );
  }
}

/// Asks for the storage password before showing encrypted files.
class _StorageGate extends StatefulWidget {
  final FileService fileService;
  final Widget child;
  const _StorageGate({required this.fileService, required this.child});

  @override
  State<_StorageGate> createState() => _StorageGateState();
}

class _StorageGateState extends State<_StorageGate> {
  final _password = TextEditingController();
  StorageState? _state;
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _check();
  }

  @override
  void dispose() {
    _password.dispose();
    super.dispose();
  }

  Future<void> _check() async {
    setState(() => _error = null);
    try {
      final s = await widget.fileService.storageState();
      if (mounted) setState(() => _state = s);
    } catch (_) {
      if (mounted) setState(() => _error = 'Could not reach the server.');
    }
  }

  Future<void> _unlock() async {
    setState(() { _busy = true; _error = null; });
    try {
      await widget.fileService.unlock(_password.text);
      _password.clear();
      await _check();
    } on PlatformException catch (_) {
      if (mounted) setState(() => _error = 'Wrong password');
    } catch (_) {
      if (mounted) setState(() => _error = 'Could not reach the server.');
    }
    if (mounted) setState(() => _busy = false);
  }

  /// Forget the key on this phone, so the files need the password again.
  Future<void> _lock() async {
    try {
      await FileService.forgetKey();
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Could not lock the files.')));
      }
      return;
    }
    if (!mounted) return;
    setState(() => _state = null); // hide them now, even with no internet
    await _check();
  }

  @override
  Widget build(BuildContext context) {
    if (_state == StorageState.open) {
      return Column(children: [
        Padding(
          padding: const EdgeInsets.only(left: 16, right: 8),
          child: Row(children: [
            const Icon(Icons.lock_outline, size: 16, color: Colors.grey),
            const SizedBox(width: 8),
            const Expanded(
              child: Text('Only you can read these files', style: TextStyle(fontSize: 13, color: Colors.grey)),
            ),
            TextButton(
              onPressed: _lock,
              child: const Text('Lock', style: TextStyle(color: Color(0xFFFF8F55))),
            ),
          ]),
        ),
        Expanded(child: widget.child),
      ]);
    }
    if (_state == null && _error == null) return const Center(child: CircularProgressIndicator());
    const muted = TextStyle(color: Colors.grey, height: 1.4);
    return ListView(padding: const EdgeInsets.all(24), children: [
      const Icon(Icons.lock_outline, size: 48, color: Color(0xFFFF8F55)),
      const SizedBox(height: 16),
      if (_state == StorageState.locked) ...[
        const Text('Your files are encrypted. Enter your storage password once to use them on this phone.', style: muted),
        const SizedBox(height: 16),
        TextField(
          controller: _password,
          obscureText: true,
          enabled: !_busy,
          decoration: const InputDecoration(labelText: 'Storage password', border: OutlineInputBorder()),
          onSubmitted: (_) => _unlock(),
        ),
        const SizedBox(height: 12),
        ElevatedButton(onPressed: _busy ? null : _unlock, child: Text(_busy ? 'Unlocking…' : 'Unlock')),
      ] else if (_state == StorageState.notSetUp) ...[
        const Text('First choose a storage password in the dashboard: open Files, then Server storage. '
            'It encrypts your files so that the server cannot read them.', style: muted),
        const SizedBox(height: 12),
        ElevatedButton(onPressed: _check, child: const Text('Check again')),
      ] else
        ElevatedButton(onPressed: _check, child: const Text('Retry')),
      if (_error != null)
        Padding(
          padding: const EdgeInsets.only(top: 12),
          child: Text(_error!, style: const TextStyle(color: Colors.red)),
        ),
    ]);
  }
}

/// The account's files on the server: tap one to save it to this phone, or add
/// files from this phone.
class _FileList extends StatefulWidget {
  final FileService fileService;
  const _FileList({required this.fileService});

  @override
  State<_FileList> createState() => _FileListState();
}

class _FileListState extends State<_FileList> {
  static const _muted = TextStyle(fontSize: 12, color: Colors.grey);

  List<Map<String, dynamic>> _entries = [];
  String _currentPath = '';
  bool _loading = true;
  String? _error;
  final List<String> _breadcrumbs = [];
  final List<_Upload> _uploads = []; // running or failed; finished ones are in _entries

  @override
  void initState() {
    super.initState();
    _load('');
  }

  void _update(VoidCallback change) {
    if (mounted) setState(change);
  }

  Future<void> _load(String path) async {
    _update(() => _error = null);
    try {
      final entries = await widget.fileService.listServerFiles(path: path);
      _update(() { _entries = entries; _currentPath = path; _loading = false; });
    } catch (e) {
      _update(() { _error = e.toString(); _loading = false; });
    }
  }

  void _open(Map<String, dynamic> entry) {
    if (entry['type'] == 'dir') {
      _breadcrumbs.add(_currentPath);
      _load(entry['path'] as String);
    } else {
      _download(entry);
    }
  }

  void _goBack() {
    if (_breadcrumbs.isEmpty) return;
    _load(_breadcrumbs.removeLast());
  }

  Future<void> _download(Map<String, dynamic> entry) async {
    final name = (entry['title'] ?? entry['name']) as String;
    final messenger = ScaffoldMessenger.of(context);
    await Permission.storage.request();

    messenger.showSnackBar(
      SnackBar(content: Text('Downloading $name…'), duration: const Duration(seconds: 60)),
    );
    try {
      final savedPath = await widget.fileService.downloadToPhone(entry, name);
      messenger.hideCurrentSnackBar();
      messenger.showSnackBar(SnackBar(
        content: Text('Saved to Downloads/$name'),
        action: SnackBarAction(label: 'Open', onPressed: () => OpenFile.open(savedPath)),
      ));
    } catch (e) {
      messenger.hideCurrentSnackBar();
      messenger.showSnackBar(SnackBar(content: Text('Download failed: $e')));
    }
  }

  Future<void> _pickAndUpload() async {
    final result = await FilePicker.platform.pickFiles(allowMultiple: true);
    if (result == null) return;

    final picked = [for (final f in result.files) if (f.path != null) (f.path!, _Upload(f.name))];
    _update(() => _uploads.insertAll(0, picked.map((p) => p.$2)));
    for (final (path, upload) in picked) {
      try {
        await widget.fileService.uploadToServer(
          path,
          onProgress: (sent, total) => _update(() => upload.progress = total > 0 ? sent / total : null),
        );
        if (!mounted) continue;
        // Uploads land in the top folder: show them there.
        _breadcrumbs.clear();
        await _load('');
        _update(() => _uploads.remove(upload));
      } catch (e) {
        _update(() => upload.error = e.toString());
      }
    }
  }

  String _formatSize(dynamic bytes) {
    if (bytes == null) return '';
    final b = (bytes as num).toInt();
    if (b < 1024) return '$b B';
    if (b < 1024 * 1024) return '${(b / 1024).toStringAsFixed(1)} KB';
    return '${(b / 1024 / 1024).toStringAsFixed(1)} MB';
  }

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: _breadcrumbs.isEmpty,
      onPopInvokedWithResult: (didPop, _) { if (!didPop) _goBack(); },
      child: Scaffold(
        backgroundColor: Colors.transparent,
        floatingActionButton: FloatingActionButton.extended(
          backgroundColor: const Color(0xFFFF6A1F),
          foregroundColor: const Color(0xFF170800),
          icon: const Icon(Icons.upload),
          label: const Text('Upload'),
          onPressed: _pickAndUpload,
        ),
        body: _loading
            ? const Center(child: CircularProgressIndicator())
            : RefreshIndicator(
                onRefresh: () => _load(_currentPath),
                child: ListView(
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: const EdgeInsets.only(bottom: 88), // clear of the button
                  children: [
                    if (_breadcrumbs.isNotEmpty)
                      ListTile(
                        leading: const Icon(Icons.arrow_back, color: Color(0xFFFF8F55)),
                        title: Text(_currentPath, overflow: TextOverflow.ellipsis),
                        onTap: _goBack,
                      ),
                    for (final u in _uploads) _uploadRow(u),
                    if (_error != null)
                      _message(Icons.error_outline, _error!,
                          action: ElevatedButton(
                              onPressed: () => _load(_currentPath), child: const Text('Retry')))
                    else if (_entries.isEmpty && _uploads.isEmpty)
                      _message(Icons.folder_open,
                          'No files yet. Upload one here or in the dashboard.\n'
                          'Files are encrypted before they leave this phone.')
                    else
                      for (final e in _entries) _fileRow(e),
                  ],
                ),
              ),
      ),
    );
  }

  Widget _message(IconData icon, String text, {Widget? action}) => Padding(
        padding: const EdgeInsets.fromLTRB(32, 96, 32, 0),
        child: Column(children: [
          Icon(icon, size: 48, color: Colors.grey),
          const SizedBox(height: 12),
          Text(text, textAlign: TextAlign.center, style: const TextStyle(color: Colors.grey, height: 1.4)),
          if (action != null) ...[const SizedBox(height: 12), action],
        ]),
      );

  Widget _fileRow(Map<String, dynamic> e) {
    final isDir = e['type'] == 'dir';
    return ListTile(
      leading: Icon(
        isDir ? Icons.folder : _fileIcon(e['mime'] as String?),
        color: isDir ? Colors.amber : const Color(0xFFFF6A1F),
      ),
      title: Text((e['title'] ?? e['name']) as String, overflow: TextOverflow.ellipsis),
      subtitle: isDir ? null : Text(_formatSize(e['size']), style: _muted),
      trailing: isDir
          ? const Icon(Icons.chevron_right, color: Colors.grey)
          : const Icon(Icons.download, color: Colors.grey, size: 20),
      onTap: () => _open(e),
    );
  }

  Widget _uploadRow(_Upload u) {
    final failed = u.error != null;
    return ListTile(
      leading: Icon(failed ? Icons.error_outline : Icons.upload_file, color: failed ? Colors.red : Colors.grey),
      title: Text(u.name, overflow: TextOverflow.ellipsis),
      subtitle: failed
          ? Text('Upload failed: ${u.error}', style: const TextStyle(fontSize: 12, color: Colors.red))
          : Padding(
              padding: const EdgeInsets.only(top: 6),
              child: LinearProgressIndicator(
                value: u.progress,
                backgroundColor: const Color(0xFF34312B),
                color: const Color(0xFFFF6A1F),
              ),
            ),
      trailing: failed
          ? IconButton(
              icon: const Icon(Icons.close, size: 20),
              tooltip: 'Dismiss',
              onPressed: () => _update(() => _uploads.remove(u)),
            )
          : null,
    );
  }

  IconData _fileIcon(String? mime) {
    if (mime == null) return Icons.insert_drive_file;
    if (mime.startsWith('image/')) return Icons.image;
    if (mime.startsWith('video/')) return Icons.video_file;
    if (mime.startsWith('audio/')) return Icons.audio_file;
    if (mime.contains('pdf')) return Icons.picture_as_pdf;
    if (mime.contains('zip') || mime.contains('archive')) return Icons.archive;
    return Icons.insert_drive_file;
  }
}

class _Upload {
  final String name;
  double? progress;
  String? error;
  _Upload(this.name);
}
