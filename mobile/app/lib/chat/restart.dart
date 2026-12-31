// The two restarts of a window, as the desktop's ↻ menu has them (web/src/plugins/controls/RestartMenu.tsx): the agent's,
// after a question, and the server's, which waits until no agent of that server works. While it waits, a chip under the
// feed says so and the tile restarts at once.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:nb_channel/nb_channel.dart' show WindowHttp;
import 'package:nb_protocol/nb_protocol.dart';

import '../comments/strings.g.dart';
import '../l10n/app_localizations.dart';
import '../theme.dart';
import '../ui/nb_icon.dart';
import 'window_sheet.dart' show SheetTile;
import 'window_tab.dart';

Future<bool> _ask(
  BuildContext context, {
  required String title,
  required String body,
  required String go,
}) async =>
    await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text(title),
        content: Text(body),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(c, false),
            child: Text(
              webString(WebKey.cancel, Localizations.localeOf(c).languageCode),
            ),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(c, true),
            child: Text(go),
          ),
        ],
      ),
    ) ??
    false;

/// POSTs [path] of the server's restart; a refusal is said in a snack bar.
Future<void> _post(
  ScaffoldMessengerState? messenger,
  String lang,
  WindowTab tab,
  String path, {
  bool now = false,
}) async {
  String? why;
  try {
    final r = await tab.connection.http?.call(
      'POST',
      path,
      headers: {'content-type': 'application/json'},
      body: utf8.encode(jsonEncode({if (now) 'now': true})),
    );
    if (r == null) {
      why = webString(WebKey.offline, lang);
    } else if (r.status != 200) {
      why = utf8.decode(r.body, allowMalformed: true);
    }
  } on Object {
    // the channel runs inside that server: its exit may cut its own answer off, and the chat shows whether it is back
  }
  if (why != null) {
    messenger?.showSnackBar(
      SnackBar(content: Text('${webString(WebKey.restartFail, lang)}$why')),
    );
  }
}

/// The window sheet's restarts. [outer] is the chat's context, which outlives the sheet.
class RestartTiles extends StatefulWidget {
  const RestartTiles(this.tab, {super.key, required this.outer});
  final WindowTab tab;
  final BuildContext outer;

  @override
  State<RestartTiles> createState() => _RestartTilesState();
}

class _RestartTilesState extends State<RestartTiles> {
  /// A launcher runs the server and starts it again; without one the server only stops.
  bool _supervised = false;

  @override
  void initState() {
    super.initState();
    _read(widget.tab.connection.http);
  }

  Future<void> _read(WindowHttp? http) async {
    try {
      final r = await http?.call('GET', '/info');
      if (r?.status != 200) return;
      final info = jsonDecode(utf8.decode(r!.body));
      if (mounted && info is Map && info['supervised'] == true) {
        setState(() => _supervised = true);
      }
    } on Object {
      // not told: the server's restart is not offered
    }
  }

  Future<void> _agent() async {
    final t = AppLocalizations.of(context);
    final yes = await _ask(
      context,
      title: t.restartAgentTitle,
      body: t.restartAgentBody,
      go: t.restart,
    );
    if (!yes) return;
    widget.tab.connection.send(const ClientMessageRestart());
    if (mounted) Navigator.pop(context);
  }

  Future<void> _server({required bool now}) async {
    final lang = Localizations.localeOf(context).languageCode;
    final messenger = ScaffoldMessenger.maybeOf(widget.outer);
    if (now &&
        !await _ask(
          context,
          title: webString(WebKey.restartNowTitle, lang),
          body: webString(WebKey.restartNowQ, lang),
          go: webString(WebKey.restartNowBtn, lang),
        )) {
      return;
    }
    if (!mounted) return;
    Navigator.pop(context);
    await _post(messenger, lang, widget.tab, '/restart-server', now: now);
  }

  @override
  Widget build(BuildContext context) {
    final lang = Localizations.localeOf(context).languageCode;
    final open = widget.tab.connection.state == TabState.open;
    final pending = widget.tab.windowState.restartPending;
    // one height, when only one of the names takes two lines
    return IntrinsicHeight(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Expanded(
            child: SheetTile(
              NbGlyph.restart,
              webString(WebKey.restartAgent, lang),
              enabled: open,
              onTap: _agent,
            ),
          ),
          if (_supervised) ...[
            const SizedBox(width: 8),
            Expanded(
              child: SheetTile(
                NbGlyph.restart,
                webString(
                  pending ? WebKey.restartServerNow : WebKey.restartServer,
                  lang,
                ),
                enabled: open,
                onTap: () => _server(now: pending),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// The server's restart waits for a pause: says so, and drops it.
class RestartPendingChip extends StatelessWidget {
  const RestartPendingChip(this.tab, {super.key});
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
              webString(WebKey.restartPending, lang),
              style: TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w600,
                color: c.accent,
              ),
            ),
          ),
          TextButton(
            onPressed: tab.connection.state == TabState.open
                ? () => _post(
                    ScaffoldMessenger.maybeOf(context),
                    lang,
                    tab,
                    '/restart-server/cancel',
                  )
                : null,
            child: Text(webString(WebKey.cancel, lang)),
          ),
        ],
      ),
    );
  }
}
