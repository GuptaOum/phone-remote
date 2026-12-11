import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

const _bg = Color(0xFF171613);
const _line = Color(0xFF34312B);
const _accent = Color(0xFFFF6A1F);
const _muted = Color(0xFFA8A297);
const _green = Color(0xFF22C55E);
const _red = Color(0xFFEF4444);

/// Pair browsers for end-to-end encryption, and switch Private mode.
/// The keys and the rules live in Kotlin (E2e.kt); this only shows them.
class EncryptionScreen extends StatefulWidget {
  const EncryptionScreen({super.key});
  @override
  State<EncryptionScreen> createState() => _EncryptionScreenState();
}

class _EncryptionScreenState extends State<EncryptionScreen> {
  static const _ch = MethodChannel('com.phoneremote/touch');

  Timer? _poll;
  Map<String, dynamic> _status = const {};
  final _code = TextEditingController();
  bool _wrong = false;

  @override
  void initState() {
    super.initState();
    _refresh();
    _poll = Timer.periodic(const Duration(milliseconds: 700), (_) => _refresh());
  }

  @override
  void dispose() {
    _poll?.cancel();
    _code.dispose();
    _ch.invokeMethod('e2ePairCancel'); // leaving the screen ends pairing
    super.dispose();
  }

  Future<void> _refresh() async {
    try {
      final s = await _ch.invokeMapMethod<String, dynamic>('e2eStatus');
      if (mounted && s != null) setState(() => _status = s);
    } catch (_) {}
  }

  Future<T?> _call<T>(String method, [Map<String, dynamic>? args]) async {
    T? r;
    try {
      r = await _ch.invokeMethod<T>(method, args);
    } catch (_) {}
    await _refresh();
    return r;
  }

  Future<void> _startPairing() {
    _code.clear();
    _wrong = false;
    return _call('e2ePairStart');
  }

  Future<void> _submitCode() async {
    if (_code.text.length != 6) return;
    final ok = await _call<bool>('e2ePairConfirm', {'code': _code.text});
    _code.clear();
    if (mounted) setState(() => _wrong = ok != true);
  }

  Future<bool> _ask(String title, String body, String yes) async =>
      await showDialog<bool>(
        context: context,
        builder: (c) => AlertDialog(
          backgroundColor: _bg,
          title: Text(title),
          content: Text(body, style: const TextStyle(color: _muted)),
          actions: [
            TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Cancel')),
            TextButton(
                onPressed: () => Navigator.pop(c, true),
                child: Text(yes, style: const TextStyle(color: _accent))),
          ],
        ),
      ) ??
      false;

  Future<void> _setPrivate(bool on) async {
    if (on &&
        !await _ask(
            'Turn on Private mode?',
            'Only your paired browsers and the encrypted AI helper will be able to use this phone. '
                'Claude connected through the Phone Remote server, without the helper, stops working with it until you turn this off.',
            'Turn on')) {
      return;
    }
    final done = await _call<bool>('e2eSetPrivate', {'on': on});
    if (done != true && mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Pair a browser first. Without one, nothing could reach this phone.')));
    }
  }

  Future<void> _remove(Map peer) async {
    if (await _ask('Remove ${peer['name']}?', 
        'Its live video stops now, and it will have to pair again. If it is lost or stolen, '
            'also use Sign out everywhere in the dashboard.', 'Remove')) {
      await _call('e2eRemove', {'id': peer['id']});
    }
  }

  @override
  Widget build(BuildContext context) {
    final peers = (_status['peers'] as List?) ?? const [];
    return Scaffold(
      backgroundColor: _bg,
      appBar: AppBar(backgroundColor: _bg, title: const Text('Encryption', style: TextStyle(fontSize: 17))),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          _card(_pairing()),
          if (peers.isNotEmpty) ...[
            const SizedBox(height: 16),
            _card([
              _title('Paired browsers'),
              for (final p in peers)
                ListTile(
                  contentPadding: EdgeInsets.zero,
                  leading: Icon(Icons.lock_outline, color: p['connected'] == true ? _green : _muted),
                  title: Text('${p['name']}'),
                  subtitle: Text(
                      p['connected'] == true
                          ? 'Connected, encrypted'
                          : 'Paired ${DateTime.fromMillisecondsSinceEpoch(p['at'] as int).toString().substring(0, 10)}',
                      style: const TextStyle(color: _muted, fontSize: 12)),
                  trailing: IconButton(
                      icon: const Icon(Icons.close), tooltip: 'Remove', onPressed: () => _remove(p as Map)),
                ),
            ]),
          ],
          const SizedBox(height: 16),
          _card([
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              activeColor: _accent,
              value: _status['private'] == true,
              onChanged: _status.isEmpty ? null : _setPrivate,
              title: const Text('Private mode'),
              subtitle: const Text(
                  'Refuse everything that is not end-to-end encrypted. '
                  'AI agents can then use this phone only through the encrypted helper.',
                  style: TextStyle(color: _muted, fontSize: 12.5)),
            ),
          ]),
        ],
      ),
    );
  }

  List<Widget> _pairing() {
    switch (_status['state']) {
      case 'waiting':
        return [
          _title('Waiting for the browser…'),
          _text('On your computer, open the dashboard, click the lock at the top, then click Pair.'),
          const LinearProgressIndicator(color: _accent, backgroundColor: _line),
          const SizedBox(height: 8),
          _button('Cancel', () => _call('e2ePairCancel'), primary: false),
        ];
      case 'compare':
        return [
          _title('Type the code shown on ${_status['name']}'),
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 8),
            child: TextField(
              controller: _code,
              autofocus: true,
              keyboardType: TextInputType.number,
              inputFormatters: [FilteringTextInputFormatter.digitsOnly],
              maxLength: 6,
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 34, fontWeight: FontWeight.bold, letterSpacing: 8),
              decoration: const InputDecoration(counterText: ''),
              onSubmitted: (_) => _submitCode(),
            ),
          ),
          if (_wrong)
            const Padding(
              padding: EdgeInsets.only(bottom: 10),
              child: Text('That is not the code. Check the browser and type it again.',
                  style: TextStyle(color: _red)),
            ),
          _text('Only type a code you can see on your own screen. Never one that someone sends or reads to you.'),
          _button('Pair', _submitCode),
          _button('Cancel', () => _call('e2ePairCancel'), primary: false),
        ];
      case 'done':
        return [
          _title('Paired with ${_status['name']}', color: _green),
          _text('Type this code into the browser to finish:'),
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 8),
            child: SelectableText(
              '${_status['confirm'] ?? ''}'.replaceAllMapped(RegExp(r'^(\d{3})'), (m) => '${m[1]} '),
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 34, fontWeight: FontWeight.bold, letterSpacing: 8),
            ),
          ),
          _text('Private mode is now on: only paired browsers and the encrypted helper can use this phone. '
              'You can turn it off below.'),
          _button('Done', () => _call('e2ePairCancel'), primary: false),
        ];
      case 'failed':
        return [
          _title('Not paired', color: _red),
          _text(switch (_status['reason']) {
            'timeout' => 'It took too long. Try again.',
            'cancelled' => 'Pairing was cancelled in the browser.',
            'mismatch' => 'The code was wrong three times, so nothing was paired. If you typed it exactly as shown, do not trust this connection.',
            'tampered' => 'The browser’s answer was altered on the way, so it was refused.',
            _ => 'Something went wrong. Try again.',
          }),
          _button('Try again', _startPairing),
        ];
      default:
        return [
          _title('End-to-end encryption'),
          _text('Pair a browser, and what passes between it and this phone (files, taps, typing, location, '
              'live video) can be read only by the two of them, not by the server.'),
          _button('Pair a browser', _startPairing),
        ];
    }
  }

  Widget _card(List<Widget> children) => Container(
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(border: Border.all(color: _line), borderRadius: BorderRadius.circular(14)),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: children),
      );

  Widget _title(String s, {Color? color}) => Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: Text(s, style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: color)),
      );

  Widget _text(String s) => Padding(
        padding: const EdgeInsets.only(bottom: 14),
        child: Text(s, style: const TextStyle(color: _muted, height: 1.4)),
      );

  Widget _button(String label, VoidCallback onTap, {bool primary = true}) => Padding(
        padding: const EdgeInsets.only(top: 4),
        child: primary
            ? FilledButton(
                style: FilledButton.styleFrom(backgroundColor: _accent, foregroundColor: Colors.black),
                onPressed: onTap,
                child: Text(label))
            : TextButton(onPressed: onTap, child: Text(label)),
      );
}
