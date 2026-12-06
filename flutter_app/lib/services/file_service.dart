import 'dart:io';
import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';

/// Whether this phone can read the account's encrypted storage.
enum StorageState { notSetUp, locked, open }

/// Files on the server. They are encrypted on this phone (Vault.kt) before they
/// leave it; the server never sees their contents or names.
class FileService {
  static const _ch = MethodChannel('com.phoneremote/touch');

  final String serverUrl;
  final String token;
  final Dio _dio = Dio();

  FileService({required this.serverUrl, this.token = ''});

  Options get _opts => Options(headers: {
        'ngrok-skip-browser-warning': '1',
        if (token.isNotEmpty) 'Authorization': 'Bearer $token',
      });

  Future<List<Map<String, dynamic>>> listServerFiles({String path = ''}) async {
    final r = await _dio.get(
      '$serverUrl/api/files',
      queryParameters: {'path': path},
      options: _opts,
    );
    final entries = List<Map<String, dynamic>>.from(r.data['entries']);
    final locked = entries.where((e) => _isLocked(e)).toList();
    final names = await _ch.invokeListMethod<String?>(
        'vaultNames', {'names': [for (final e in locked) e['name']]});
    for (var i = 0; i < locked.length; i++) {
      locked[i]['title'] = names?[i];
      locked[i]['size'] = _plainSize(locked[i]['size'] as int);
    }
    return entries;
  }

  static bool _isLocked(Map<String, dynamic> e) =>
      e['type'] == 'file' && (e['name'] as String).startsWith('e1~');

  /// What an encrypted file of this size holds (see vault.js).
  static int _plainSize(int size) {
    const piece = 1024 * 1024 + 16;
    final body = size - 24;
    final pieces = (body + piece - 1) ~/ piece;
    final plain = body - 16 * (pieces < 1 ? 1 : pieces);
    return plain < 0 ? 0 : plain;
  }

  Future<Map<String, dynamic>?> _vault() async {
    final r = await _dio.get('$serverUrl/api/files/vault', options: _opts);
    return (r.data['vault'] as Map?)?.cast<String, dynamic>();
  }

  Future<StorageState> storageState() async {
    final mine = await _ch.invokeMethod<String>('vaultId');
    final vault = await _vault();
    if (mine != null && (vault == null || vault['id'] == mine)) return StorageState.open;
    return vault == null ? StorageState.notSetUp : StorageState.locked;
  }

  /// Throws when the password is wrong.
  Future<void> unlock(String password) async {
    final v = (await _vault())!;
    await _ch.invokeMethod('vaultUnlock', {
      'id': v['id'], 'password': password, 'salt': v['salt'], 'iterations': v['iterations'], 'key': v['key'],
    });
  }

  static Future<void> forgetKey() => _ch.invokeMethod('vaultLock');

  Future<String> downloadToPhone(Map<String, dynamic> entry, String filename,
      {void Function(int, int)? onProgress}) async {
    Directory? dir;
    try {
      dir = Directory('/storage/emulated/0/Download');
      if (!dir.existsSync()) dir = await getExternalStorageDirectory();
    } catch (_) {
      dir = await getExternalStorageDirectory();
    }
    final savePath = '${dir!.path}/${filename.split('/').last}';
    final locked = _isLocked(entry);
    final target = locked ? await _tempPath() : savePath;
    try {
      await _dio.download(
        '$serverUrl/api/files/download',
        target,
        queryParameters: {'path': entry['path']},
        options: _opts,
        onReceiveProgress: onProgress,
      );
      if (locked) {
        await _ch.invokeMethod('vaultOpenFile', {'src': target, 'dst': savePath, 'locked': entry['name']});
      }
    } finally {
      if (locked) _delete(target);
    }
    return savePath;
  }

  Future<void> uploadToServer(String filePath,
      {void Function(int, int)? onProgress}) async {
    final locked = await _ch.invokeMethod<String>('vaultLockName', {'name': filePath.split('/').last});
    final temp = await _tempPath();
    try {
      await _ch.invokeMethod('vaultLockFile', {'src': filePath, 'dst': temp, 'locked': locked});
      await _dio.post(
        '$serverUrl/api/files/upload',
        data: FormData.fromMap({'files': await MultipartFile.fromFile(temp, filename: locked)}),
        options: _opts,
        onSendProgress: onProgress,
      );
    } finally {
      _delete(temp);
    }
  }

  Future<String> _tempPath() async =>
      '${(await getTemporaryDirectory()).path}/vault-${DateTime.now().microsecondsSinceEpoch}';

  void _delete(String path) {
    try {
      File(path).deleteSync();
    } catch (_) {}
  }
}
