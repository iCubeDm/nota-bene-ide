// What is done to a session besides opening it, as the desktop's Sessions menu has it
// (web/src/plugins/controls/SessionPicker.tsx): a new name, the archive, which only hides it, and a delete for good.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:nb_channel/nb_channel.dart' show WindowHttp;

import '../comments/strings.g.dart';
import '../l10n/app_localizations.dart';
import '../theme.dart';
import '../ui/pick_sheet.dart';

/// The longest name the server takes (server/src/sessions.ts).
const _maxTitle = 200;

/// Asks what to do to session [id]; true when it was done. [http] reaches a window of the session's agent and profile.
Future<bool> showSessionMenu(
  BuildContext context, {
  required WindowHttp? Function() http,
  required String id,
  required String title,
  // an agent has it open: it can only be renamed, which is asked at once
  required bool open,
  bool archived = false,
  // its agent deletes sessions
  required bool deletes,
}) async =>
    await showPickSheet<bool>(
      context,
      _SessionMenu(
        http: http,
        id: id,
        title: title,
        open: open,
        archived: archived,
        deletes: deletes,
      ),
    ) ??
    false;

class _SessionMenu extends StatefulWidget {
  const _SessionMenu({
    required this.http,
    required this.id,
    required this.title,
    required this.open,
    required this.archived,
    required this.deletes,
  });
  final WindowHttp? Function() http;
  final String id, title;
  final bool open, archived, deletes;

  @override
  State<_SessionMenu> createState() => _SessionMenuState();
}

enum _Ask { rename, delete }

class _SessionMenuState extends State<_SessionMenu> {
  late final _name = TextEditingController(text: widget.title)
    ..selection = TextSelection(
      baseOffset: 0,
      extentOffset: widget.title.length,
    );
  late _Ask? _ask = widget.open ? _Ask.rename : null;

  /// A request is on its way; what was said of the last one that failed.
  bool _busy = false;
  String? _refused;

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  void _asking(_Ask? a) {
    if (_busy) return;
    setState(() {
      _ask = a;
      _refused = null;
    });
  }

  /// Null when [action] was done, else why not.
  Future<String?> _post(String action, Map<String, Object?> body) async {
    final offline = webString(
      WebKey.offline,
      Localizations.localeOf(context).languageCode,
    );
    try {
      final r = await widget.http()?.call(
        'POST',
        '/sessions/$action',
        headers: {'content-type': 'application/json'},
        body: utf8.encode(jsonEncode({'id': widget.id, ...body})),
      );
      if (r == null) return offline;
      if (r.status == 200) return null;
      final why = utf8.decode(r.body, allowMalformed: true);
      // already deleted elsewhere: what was asked for
      if (r.status == 404 && why == 'no such session') return null;
      return why.isEmpty ? '${r.status}' : why;
    } on Object {
      return offline;
    }
  }

  Future<void> _do(
    String action,
    WebKey failed, [
    Map<String, Object?> body = const {},
  ]) async {
    if (_busy) return;
    final lang = Localizations.localeOf(context).languageCode;
    setState(() {
      _busy = true;
      _refused = null;
    });
    final why = await _post(action, body);
    if (!mounted) return;
    if (why == null) return Navigator.of(context).pop(true);
    setState(() {
      _busy = false;
      _refused = '${webString(failed, lang)}$why';
    });
  }

  void _rename() {
    final name = _name.text.trim();
    if (name.isEmpty) return;
    if (name == widget.title) return Navigator.of(context).pop();
    _do('rename', WebKey.renameFail, {'title': name});
  }

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final lang = Localizations.localeOf(context).languageCode;
    final refused = switch (_refused) {
      final r? => (lead: r, detail: null),
      null => null,
    };
    final title = widget.title.isEmpty ? t.untitled : widget.title;
    final cancel = _busy
        ? null
        : widget.open
        ? () => Navigator.of(context).pop()
        : () => _asking(null);
    Widget row(WebKey key, VoidCallback go, {Color? colour}) => PickRow(
      key: ValueKey(key),
      label: webString(key, lang),
      colour: colour,
      selected: false,
      onTap: go,
    );
    return PickFrame(
      title: _ask == null ? title : null,
      search: null,
      builder: (context, _) => switch (_ask) {
        _Ask.rename => [
          PickAsk(
            title: webString(WebKey.renameSess, lang),
            refused: refused,
            onCancel: cancel,
            field: TextField(
              controller: _name,
              autofocus: true,
              enabled: !_busy,
              maxLength: _maxTitle,
              textCapitalization: TextCapitalization.sentences,
              textInputAction: TextInputAction.done,
              onSubmitted: (_) => _rename(),
              decoration: InputDecoration(
                isDense: true,
                counterText: '',
                hintText: t.untitled,
                border: const OutlineInputBorder(),
              ),
            ),
            actions: [
              ListenableBuilder(
                listenable: _name,
                builder: (context, _) => FilledButton(
                  onPressed: _busy || _name.text.trim().isEmpty
                      ? null
                      : _rename,
                  child: Text(webString(WebKey.save, lang)),
                ),
              ),
            ],
          ),
        ],
        _Ask.delete => [
          PickAsk(
            title: batchTemplate(BatchKey.deleteQ, lang, [title]),
            note: webString(WebKey.deleteWarn, lang),
            refused: refused,
            onCancel: cancel,
            actions: [
              FilledButton(
                style: FilledButton.styleFrom(
                  backgroundColor: c.destructive,
                  foregroundColor: c.background,
                ),
                onPressed: _busy
                    ? null
                    : () => _do('delete', WebKey.deleteFail),
                child: Text(webString(WebKey.deleteBtn, lang)),
              ),
            ],
          ),
        ],
        null => [
          row(WebKey.renameSess, () => _asking(_Ask.rename)),
          widget.archived
              ? row(
                  WebKey.restoreSess,
                  () => _do('archive', WebKey.restoreFail, {'archived': false}),
                )
              : row(
                  WebKey.archiveSess,
                  () => _do('archive', WebKey.archiveFail, {'archived': true}),
                ),
          if (widget.deletes)
            row(
              WebKey.deleteSess,
              () => _asking(_Ask.delete),
              colour: c.destructive,
            ),
          if (_refused case final r?)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
              child: Semantics(
                liveRegion: true,
                child: Text(
                  r,
                  style: TextStyle(fontSize: 13, color: c.destructive),
                ),
              ),
            ),
        ],
      },
    );
  }
}
