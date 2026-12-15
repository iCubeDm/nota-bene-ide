// Issue 771: the agent's login is gone (the window's `sign-in`). The chip under the feed says so; its sheet gets the
// computer's sign-in link, opens claude.ai in the phone's browser and takes the code that page shows, as the desktop's
// control does. The texts are the web's own.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../comments/strings.g.dart';
import '../theme.dart';
import 'window_tab.dart';

class SignInChip extends StatelessWidget {
  const SignInChip(this.tab, {super.key});
  final WindowTab tab;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    final lang = Localizations.localeOf(context).languageCode;
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 4, 8, 4),
      child: Row(
        children: [
          Expanded(
            child: Text(
              webString(WebKey.agentSignInTip, lang),
              style: TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w600,
                color: c.accent,
              ),
            ),
          ),
          TextButton(
            onPressed: tab.connection.state == TabState.open
                ? () => showSignInSheet(context, tab)
                : null,
            child: Text(webString(WebKey.agentSignInClaude, lang)),
          ),
        ],
      ),
    );
  }
}

Future<void> showSignInSheet(BuildContext context, WindowTab tab) {
  final c = Theme.of(context).extension<NbColors>()!;
  return showModalBottomSheet<void>(
    context: context,
    useSafeArea: true,
    isScrollControlled: true,
    backgroundColor: c.popover,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
    ),
    builder: (_) => SignInSheet(tab: tab),
  );
}

class SignInSheet extends StatefulWidget {
  const SignInSheet({super.key, required this.tab});
  final WindowTab tab;

  @override
  State<SignInSheet> createState() => _SignInSheetState();
}

class _SignInSheetState extends State<SignInSheet> {
  final _code = TextEditingController();
  String _url = '';
  String _error = '';
  bool _busy = true;

  @override
  void initState() {
    super.initState();
    widget.tab.addListener(_signedIn);
    _start();
  }

  @override
  void dispose() {
    widget.tab.removeListener(_signedIn);
    _code.dispose();
    super.dispose();
  }

  // signed in, from here or from any other client: the window says so, and the sheet has nothing left to do
  void _signedIn() {
    if (mounted && !widget.tab.windowState.signIn) Navigator.of(context).pop();
  }

  /// `POST /agent-account`: the link, or with [code] the sign-in; the window's reason when it fails.
  Future<Map<Object?, Object?>?> _post([String? code]) async {
    setState(() {
      _busy = true;
      _error = '';
    });
    try {
      final r = await widget.tab.repository.write(
        'POST',
        '/agent-account',
        headers: {'content-type': 'application/json'},
        body: utf8.encode(jsonEncode(code == null ? {} : {'code': code})),
      );
      final v = r.body.isEmpty ? null : jsonDecode(utf8.decode(r.body));
      final body = v is Map ? v : const <Object?, Object?>{};
      if (r.status == 200) return body;
      _fail(
        body['error'] is String ? body['error'] as String : 'HTTP ${r.status}',
      );
    } catch (e) {
      _fail(webString(WebKey.offline, _lang));
    }
    return null;
  }

  String get _lang => Localizations.localeOf(context).languageCode;

  void _fail(String why) {
    if (mounted) setState(() => _error = why);
  }

  Future<void> _start() async {
    final b = await _post();
    if (!mounted) return;
    setState(() {
      _busy = false;
      if (b?['url'] is String) _url = b!['url'] as String;
    });
  }

  Future<void> _send() async {
    final code = _code.text.trim();
    if (code.isEmpty) return;
    await _post(code);
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    final lang = _lang;
    return Padding(
      padding: EdgeInsets.fromLTRB(
        20,
        16,
        20,
        16 + MediaQuery.viewInsetsOf(context).bottom,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            webString(WebKey.agentSignInTip, lang),
            style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
          ),
          const SizedBox(height: 12),
          OutlinedButton(
            onPressed: _url.isEmpty
                ? null
                : () => launchUrl(
                    Uri.parse(_url),
                    mode: LaunchMode.externalApplication,
                  ),
            child: const Text('claude.ai ↗'),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _code,
            enabled: _url.isNotEmpty,
            autocorrect: false,
            enableSuggestions: false,
            decoration: InputDecoration(
              hintText: webString(WebKey.agentSignInCode, lang),
            ),
            onSubmitted: (_) => _send(),
          ),
          const SizedBox(height: 12),
          FilledButton(
            onPressed: _busy || _url.isEmpty ? null : _send,
            child: Text(webString(WebKey.agentSignInSend, lang)),
          ),
          if (_error.isNotEmpty) ...[
            const SizedBox(height: 8),
            Text(_error, style: TextStyle(color: c.destructive)),
          ],
        ],
      ),
    );
  }
}
