// The start screen: the session list grouped by host; at start, the chat opened last on this phone when its host is
// online and still lists that window.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:nb_channel/nb_channel.dart';

import 'hosts/host_link.dart';
import 'hosts/icon_flow.dart';
import 'store/folds.dart';
import 'store/project_icons.dart';
import 'hosts/project_node.dart' show ProjectActions;
import 'hosts/hosts_screen.dart';
import 'hosts/project_icon.dart' show providerName;
import 'hosts/rename_host.dart';
import 'l10n/app_localizations.dart';
import 'comments/strings.g.dart';
import 'notify/visible.dart';
import 'store/hosts.dart';
import 'store/unread.dart';
import 'ui/paper.dart';
import 'update/update_row.dart';
import 'update/updates.dart';

typedef ChatBuilder = Widget Function(String hostId, HostWindow w);

class Home extends StatefulWidget {
  const Home({
    super.key,
    required this.hosts,
    required this.unread,
    required this.icons,
    required this.folds,
    required this.links,
    required this.onPair,
    required this.chat,
    this.onSettings,
    this.updates,
    this.opened,
    this.clock = DateTime.now,
  });

  final Hosts hosts;
  final Unread unread;
  final ProjectIcons icons;
  final Folds folds;
  final DateTime Function() clock;
  final Links links;
  final VoidCallback onPair;
  final VoidCallback? onSettings;

  /// The app's own update, over the list; none in a local build.
  final Updates? updates;
  final ChatBuilder chat;

  /// The chats to go to (a tapped notification, a session opened beside): each opens, over whatever chat is open.
  final Stream<ChatPlace>? opened;

  @override
  State<Home> createState() => _HomeState();
}

class _HomeState extends State<Home> {
  StreamSubscription<ChatPlace>? _tapped;
  bool _lastTried = false;

  /// A tapped notification's chat, opened as the last chat is at start (once its host has answered).
  String? _want;

  @override
  void initState() {
    super.initState();
    widget.links.addListener(_changed);
    widget.hosts.addListener(_changed);
    widget.unread.addListener(_changed);
    _tapped = widget.opened?.listen((p) {
      _want = '${p.hostId} ${p.window}';
      _lastTried = false;
      _openLast();
    });
    WidgetsBinding.instance.addPostFrameCallback((_) => _openLast());
  }

  @override
  void dispose() {
    widget.links.removeListener(_changed);
    widget.hosts.removeListener(_changed);
    widget.unread.removeListener(_changed);
    unawaited(_tapped?.cancel());
    super.dispose();
  }

  void _changed() {
    if (!mounted) return;
    setState(() {});
    _openLast();
  }

  /// Once, at start: the last chat, if its host answers and still lists it before anything else happens. Again for
  /// each tapped notification.
  void _openLast() {
    if (_lastTried || !mounted) return;
    final last = (_want ?? widget.hosts.lastChat)?.split(' ');
    if (last == null || last.length < 2) {
      _lastTried = true;
      return;
    }
    final link = widget.links.of(last[0]);
    if (link == null) {
      _lastTried = true;
      return;
    }
    if (link.state == LinkState.connecting) return; // wait for the first answer
    _lastTried = true;
    if (link.state != LinkState.online) return;
    // `hostId key`; an older install stored `hostId port root`, found once by port and folder and saved anew on open
    final port = last.length > 2 ? int.tryParse(last[1]) : null;
    final root = last.sublist(2).join(' ');
    final w = link.windows
        .where(
          (w) => port == null
              ? w.key == last[1]
              : w.port == port && w.root == root,
        )
        .firstOrNull;
    if (w != null) _open(link, w);
  }

  void _open(HostLink link, HostWindow w) {
    _lastTried = true;
    _want = null;
    unawaited(widget.hosts.setLastChat('${link.host.id} ${w.key}'));
    Navigator.of(context)
      ..popUntil((r) => r.isFirst)
      ..push(
        MaterialPageRoute<void>(builder: (_) => widget.chat(link.host.id, w)),
      );
  }

  /// A recent folder: the computer opens it.
  void _openRecent(HostLink link, HostRecent r) =>
      unawaited(_opening(link, r.root, link.open(r)));

  /// A chat the computer is asked to open: shown as a tapped window's is, unless another screen came up meanwhile.
  Future<void> _opening(HostLink link, String root, Future<HostWindow> asked) {
    final t = AppLocalizations.of(context);
    final messenger = ScaffoldMessenger.of(context);
    return asked.then(
      (w) {
        if (mounted && (ModalRoute.of(context)?.isCurrent ?? true)) {
          _open(link, w);
        }
      },
      onError: (Object _) {
        messenger.showSnackBar(
          SnackBar(content: Text(t.openFailed(folderOf(root)))),
        );
      },
    );
  }

  /// Close this agent: asked first, as on the desktop; its session stays.
  Future<void> _closeAgent(HostLink link, HostWindow w) async {
    final lang = Localizations.localeOf(context).languageCode;
    final messenger = ScaffoldMessenger.of(context);
    final name = [providerName(w.provider), ?w.title].join(' · ');
    final yes = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(webString(WebKey.agentCloseQ, lang)),
        content: Text(batchTemplate(BatchKey.agentCloseBody, lang, [name])),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: Text(webString(WebKey.cancel, lang)),
          ),
          FilledButton(
            onPressed: () => Navigator.of(context).pop(true),
            child: Text(webString(WebKey.agentClose, lang)),
          ),
        ],
      ),
    );
    if (yes != true) return;
    try {
      await link.closeAgent(w);
    } on Object catch (e) {
      final why = e is StreamClosed ? e.reason ?? '${e.code}' : '$e';
      messenger.showSnackBar(
        SnackBar(
          content: Text(batchTemplate(BatchKey.projStopFail, lang, [why])),
        ),
      );
    }
  }

  /// Mark read: the window marks its session read for every client; the row shows none at once, held until
  /// a list after it says so (an older computer has no such route: the phone alone holds it).
  void _markRead(HostLink link, HostWindow w) {
    widget.unread.read(link.host.id, w);
    final http = windowHttp(link, w), session = w.session;
    if (http == null || session == null) return;
    unawaited(
      http(
        'POST',
        '/seen',
        headers: {'content-type': 'application/json'},
        body: utf8.encode(jsonEncode({'session': session})),
      ).then((_) {}, onError: (Object _) {}),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final empty = widget.hosts.all.isEmpty;
    return Scaffold(
      appBar: AppBar(
        title: Text(t.appTitle),
        actions: [
          if (!empty)
            IconButton(
              tooltip: t.pairHost,
              icon: const Icon(Icons.qr_code_scanner),
              onPressed: widget.onPair,
            ),
          if (widget.onSettings != null)
            IconButton(
              tooltip: webString(WebKey.settings, t.localeName),
              icon: const Icon(Icons.settings_outlined),
              onPressed: widget.onSettings,
            ),
        ],
      ),
      body: Paper(
        child: empty
            ? Center(
                child: Padding(
                  padding: const EdgeInsets.all(24),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(t.noHosts, textAlign: TextAlign.center),
                      const SizedBox(height: 16),
                      FilledButton.icon(
                        onPressed: widget.onPair,
                        icon: const Icon(Icons.qr_code_scanner),
                        label: Text(t.pairHost),
                      ),
                    ],
                  ),
                ),
              )
            : HostsList(
                links: widget.links.all,
                head: switch (widget.updates) {
                  final u? => UpdateRow(
                    updates: u,
                    wrap: (row) => PaperCard(child: row),
                  ),
                  null => null,
                },
                unread: widget.unread,
                icons: widget.icons,
                clock: widget.clock,
                folds: widget.folds,
                actions: ProjectActions(
                  open: _open,
                  markRead: _markRead,
                  beside: (l, w, session) =>
                      _opening(l, w.root, l.openBeside(w, session)),
                  close: _closeAgent,
                  setIcon: (l, w) => setProjectIconFlow(context, l, w),
                  removeIcon: (l, w) => removeProjectIconFlow(context, l, w),
                ),
                onForget: (l) => widget.hosts.forget(l.host.id),
                onOpenRecent: _openRecent,
                onRename: (l) =>
                    renameHostDialog(context, widget.hosts, l.host),
                onRefresh: widget.links.refresh,
              ),
      ),
    );
  }
}
