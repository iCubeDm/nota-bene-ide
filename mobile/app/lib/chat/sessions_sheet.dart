// The project's sessions, as the desktop's Sessions menu lists them (web/src/plugins/controls/SessionPicker.tsx): one
// opens in this chat (the window's agent switches to it) or in a new chat (one more agent on the folder, live beside this
// one); one another chat has open goes to that chat.
import 'package:flutter/material.dart';
import 'package:nb_channel/nb_channel.dart' show HostWindow, HostWindowKey;
import 'package:nb_protocol/nb_protocol.dart'
    show Feature, SessionRow, SessionsView;

import '../comments/strings.g.dart';
import '../files/text_file_screen.dart' show ErrorRetry;
import '../hosts/hosts_screen.dart' show folderOf;
import '../l10n/app_localizations.dart';
import '../theme.dart';
import '../ui/pick_sheet.dart';
import '../ui/time.dart';
import 'window_tab.dart';

/// [onOpen] goes to another window's chat; without it sessions open in this chat only.
Future<void> showSessionsSheet(
  BuildContext context,
  WindowTab tab, {
  void Function(HostWindow w)? onOpen,
}) async {
  final messenger = ScaffoldMessenger.of(context);
  final lang = Localizations.localeOf(context).languageCode;
  final going = await showPickSheet<Future<String?>>(
    context,
    SessionsSheet(tab: tab, onOpen: onOpen),
  );
  final refused = await going;
  if (refused == null || !context.mounted) return;
  messenger.showSnackBar(
    SnackBar(
      content: Text(
        '${webString(WebKey.switchFail, lang)}'
        '${refused.isEmpty ? webString(WebKey.offline, lang) : refused}',
      ),
    ),
  );
}

/// Pops with the switch it began in this chat.
class SessionsSheet extends StatefulWidget {
  const SessionsSheet({super.key, required this.tab, this.onOpen});
  final WindowTab tab;
  final void Function(HostWindow w)? onOpen;

  @override
  State<SessionsSheet> createState() => _SessionsSheetState();
}

/// The session asked about; `id` null: a new one.
typedef _Ask = ({String? id, String title});

class _SessionsSheetState extends State<SessionsSheet> {
  SessionsView? _view;
  bool _failed = false;
  _Ask? _ask;

  /// A new chat is on its way, or did not open.
  bool _starting = false, _notOpened = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() => _failed = false);
    SessionsView? view;
    try {
      view = await widget.tab.repository.sessions();
    } on Object {
      view = null;
    }
    if (!mounted) return;
    setState(() {
      _view = view;
      _failed = view == null;
    });
  }

  /// The other window of this folder's agent that has session [id] open.
  HostWindow? _elsewhere(String id) {
    final conn = widget.tab.connection, own = conn.window;
    if (widget.onOpen == null) return null;
    return conn.link.windows
        .where(
          (w) =>
              w.provider == conn.provider &&
              w.session == id &&
              w.key != own?.key,
        )
        .firstOrNull;
  }

  void _here(_Ask a) => Navigator.of(context).pop(
    widget.tab.windowState.switchSession(
      a.id,
      _view?.root ?? widget.tab.connection.root,
    ),
  );

  Future<void> _beside(_Ask a, HostWindow own) async {
    setState(() {
      _starting = true;
      _notOpened = false;
    });
    HostWindow? w;
    try {
      w = await widget.tab.connection.link.openBeside(own, a.id);
    } on Object {
      w = null;
    }
    // the sheet was closed meanwhile: the chat is in the list
    if (!mounted) return;
    if (w != null) return widget.onOpen!(w);
    setState(() {
      _starting = false;
      _notOpened = true;
    });
  }

  void _asking(_Ask? a) {
    if (_starting) return;
    setState(() {
      _ask = a;
      _notOpened = false;
    });
  }

  Widget _question(BuildContext context, _Ask a) {
    final t = AppLocalizations.of(context);
    final lang = Localizations.localeOf(context).languageCode;
    final tab = widget.tab, conn = tab.connection, own = conn.window;
    final live = conn.state == TabState.open && !tab.windowState.switching;
    final busy = tab.windowState.busy;
    final beside = widget.onOpen != null && conn.link.has(Feature.sideBySide)
        ? own
        : null;
    final here = live && !busy && !_starting ? () => _here(a) : null;
    final hereLabel = Text(t.inThisChat, textAlign: TextAlign.center);
    return PickAsk(
      key: ValueKey('ask-${a.id ?? 'new'}'),
      title: a.id == null
          ? webString(WebKey.newQ, lang)
          : batchTemplate(BatchKey.openQ, lang, [a.title]),
      note: busy ? webString(WebKey.working, lang) : null,
      refused: _notOpened
          ? (lead: t.openFailed(folderOf(conn.root)), detail: null)
          : null,
      onCancel: _starting ? null : () => _asking(null),
      actions: [
        if (beside == null)
          FilledButton(onPressed: here, child: hereLabel)
        else ...[
          OutlinedButton(onPressed: here, child: hereLabel),
          FilledButton(
            onPressed: live && !_starting ? () => _beside(a, beside) : null,
            child: Text(
              _starting ? t.startingProject : t.inNewChat,
              textAlign: TextAlign.center,
            ),
          ),
        ],
      ],
    );
  }

  Widget _row(BuildContext context, SessionRow s, String? current) {
    final t = AppLocalizations.of(context);
    final lang = Localizations.localeOf(context).languageCode;
    final title = s.title.isEmpty ? t.untitled : s.title;
    final other = _elsewhere(s.id);
    final at = DateTime.fromMillisecondsSinceEpoch(s.at.toInt());
    final when = ago(t, DateTime.now().difference(at));
    return PickRow(
      key: ValueKey('session-${s.id}'),
      label: title,
      detail: other == null ? when : '$when${webString(WebKey.openNow, lang)}',
      selected: s.id == current,
      onTap: s.id == current
          ? () => Navigator.of(context).pop()
          : other != null
          ? () => widget.onOpen!(other)
          : () => _asking((id: s.id, title: title)),
    );
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: Listenable.merge([widget.tab, widget.tab.connection.link]),
    builder: (context, _) {
      final c = Theme.of(context).extension<NbColors>()!;
      final lang = Localizations.localeOf(context).languageCode;
      final view = _view, ask = _ask;
      final current = widget.tab.windowState.feed.sessionId;
      // this folder's, the archived ones out unless open, as the desktop's menu
      final rows = [
        if (view != null)
          for (final s in view.sessions)
            if (s.cwd == view.root && (s.archived != true || s.id == current))
              s,
      ];
      return PickFrame(
        title: webString(WebKey.sessions, lang),
        search: rows.length > pickSearchFrom
            ? webString(WebKey.sessFilter, lang)
            : null,
        builder: (context, q) => [
          if (ask != null && ask.id == null)
            _question(context, ask)
          else if (q.isEmpty)
            PickRow(
              key: const ValueKey('session-new'),
              label: webString(WebKey.projNewSess, lang),
              colour: c.primary,
              selected: false,
              onTap: () => _asking((id: null, title: '')),
            ),
          if (_failed)
            Padding(
              padding: const EdgeInsets.all(24),
              child: ErrorRetry(
                message: webString(
                  WebKey.sessFail,
                  lang,
                ).replaceFirst(RegExp(r'[:：]\s*$'), ''),
                onRetry: _load,
              ),
            )
          else if (view == null)
            const Padding(
              padding: EdgeInsets.all(24),
              child: Center(child: CircularProgressIndicator()),
            ),
          for (final s in rows)
            if (s.id == ask?.id)
              _question(context, ask!)
            else if (s.title.toLowerCase().contains(q))
              _row(context, s, current),
        ],
      );
    },
  );
}
