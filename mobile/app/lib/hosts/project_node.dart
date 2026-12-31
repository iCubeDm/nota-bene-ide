// A project of the list as a tree: its row (the folder, what its chats say last), and under it, unfolded, its sessions:
// the open chats, the earlier ones, and a new one. An earlier or a new one opens as a chat of its own.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import 'package:nb_channel/nb_channel.dart';
import 'package:nb_protocol/nb_protocol.dart'
    show Feature, SessionRow, SessionsView;

import '../chat/chat_header.dart' show providerLetter;
import '../chat/session_menu.dart';
import '../comments/strings.g.dart';
import '../l10n/app_localizations.dart';
import '../store/folds.dart';
import '../store/project_icons.dart';
import '../store/unread.dart';
import '../theme.dart';
import '../ui/motion.dart';
import 'host_link.dart';
import 'project_icon.dart';

String folderOf(String root) {
  final parts = root.split(RegExp(r'[\\/]')).where((p) => p.isNotEmpty);
  return parts.isEmpty ? root : parts.last;
}

/// The time of a row: `HH:mm` today, the short weekday within the last week, else day and month (`d.MM`).
String rowTime(DateTime at, DateTime now, String locale) {
  final day = DateTime(at.year, at.month, at.day);
  final today = DateTime(now.year, now.month, now.day);
  final days = today.difference(day).inDays;
  if (days == 0) return DateFormat.Hm(locale).format(at);
  if (days > 0 && days < 7) return DateFormat.E(locale).format(at);
  return DateFormat('d.MM', locale).format(at);
}

/// A computer's windows by project, in the order the first of each came.
List<List<HostWindow>> groupWindows(List<HostWindow> ws) {
  final by = <String, List<HostWindow>>{};
  for (final w in ws) {
    (by[w.root] ??= []).add(w);
  }
  return [...by.values];
}

typedef WindowAction = void Function(HostLink link, HostWindow w);

/// What a project's rows do.
class ProjectActions {
  const ProjectActions({
    required this.open,
    required this.markRead,
    this.beside,
    this.close,
    this.setIcon,
    this.removeIcon,
  });

  final WindowAction open, markRead;

  /// Opens a session (null: a new one) of the window's folder as a chat of its own; done when it opened or did not.
  final Future<void> Function(HostLink link, HostWindow w, String? session)?
  beside;

  /// Closes the window's agent.
  final WindowAction? close;

  /// The project's picture.
  final WindowAction? setIcon, removeIcon;
}

/// Earlier sessions shown before "Show all".
const _earlierShown = 3;

class ProjectNode extends StatefulWidget {
  const ProjectNode({
    super.key,
    required this.link,
    required this.windows,
    required this.icons,
    required this.unread,
    required this.folds,
    required this.clock,
    required this.actions,
    this.strip,
  });

  final HostLink link;

  /// The project's open chats, at least one.
  final List<HostWindow> windows;
  final ProjectIcons icons;
  final Unread unread;
  final Folds folds;
  final DateTime Function() clock;
  final ProjectActions actions;

  /// The profile colour of the strip (two or more profiles on the computer).
  final String? strip;

  @override
  State<ProjectNode> createState() => _ProjectNodeState();
}

class _ProjectNodeState extends State<ProjectNode> {
  /// Each earlier session with a window of the agent that has it; null until read.
  List<(SessionRow, HostWindow)>? _sessions;
  bool _failed = false, _all = false;

  /// What [_sessions] was read for: read again when a chat opens, closes or changes its session.
  String? _readFor;

  /// The session being opened, 'new' for a new one.
  String? _starting;

  HostWindow get _first => widget.windows.first;
  bool get _online => widget.link.state == LinkState.online;

  /// The computer opens a session as a chat of its own.
  bool get _besides =>
      widget.actions.beside != null && widget.link.has(Feature.sideBySide);
  bool get _folds => widget.windows.length > 1 || _besides;
  String get _id => '${widget.link.host.id} ${_first.root}';
  bool get _open =>
      _folds && widget.folds.open(_id, orElse: widget.windows.length > 1);

  @override
  void initState() {
    super.initState();
    _read();
  }

  @override
  void didUpdateWidget(ProjectNode old) {
    super.didUpdateWidget(old);
    _read();
  }

  void _toggle() {
    setState(() => widget.folds.set(_id, !_open));
    _failed = false;
    _read();
  }

  /// Reads the sessions of each kind of agent the project has open, while it is unfolded.
  Future<void> _read() async {
    if (!_open || !_besides || !_online || _failed) return;
    final of = [for (final w in widget.windows) '${w.key} ${w.session}'].join();
    if (of == _readFor) return;
    _readFor = of;
    final agents = {
      for (final w in widget.windows.reversed) w.provider: w,
    }.values;
    List<(SessionRow, HostWindow)>? found;
    try {
      found = [for (final l in await Future.wait(agents.map(_sessionsOf))) ...l]
        ..sort((a, b) => b.$1.at.compareTo(a.$1.at));
    } on Object {
      found = null;
    }
    if (!mounted || _readFor != of) return;
    setState(() {
      _failed = found == null;
      if (found == null) {
        _readFor = null;
      } else {
        _sessions = found;
      }
    });
  }

  Future<List<(SessionRow, HostWindow)>> _sessionsOf(HostWindow w) async {
    final http = windowHttp(widget.link, w);
    if (http == null) throw ChannelError('offline');
    final r = await http('GET', '/sessions');
    if (r.status != 200) throw ChannelError('sessions: ${r.status}');
    final v = SessionsView.fromJson(
      (jsonDecode(utf8.decode(r.body)) as Map).cast<String, Object?>(),
    );
    return [
      for (final s in v.sessions)
        if (s.cwd == v.root && s.archived != true) (s, w),
    ];
  }

  Future<void> _beside(HostWindow w, String? session) async {
    if (_starting != null) return;
    setState(() => _starting = session ?? 'new');
    await widget.actions.beside!(widget.link, w, session);
    if (mounted) setState(() => _starting = null);
  }

  /// The menu of session [id], which [w]'s agent has; [open] in it, or an earlier one.
  Future<void> _sessionMenu(
    HostWindow w,
    String id,
    String title, {
    required bool open,
  }) async {
    final done = await showSessionMenu(
      context,
      http: () => windowHttp(widget.link, w),
      id: id,
      title: title,
      open: open,
      // the list says nothing of what its agents can; omp's keep every session
      deletes: w.provider != AgentProvider.omp,
    );
    if (!done || !mounted) return;
    _readFor = null;
    await _read();
  }

  /// A long-press: what is done to [ws], one chat or the whole project ([project]: its picture too).
  Future<void> _menu(List<HostWindow> ws, {bool project = false}) {
    final t = AppLocalizations.of(context);
    final a = widget.actions, l = widget.link, w = ws.first;
    final one = ws.length == 1;
    return showModalBottomSheet<void>(
      context: context,
      builder: (sheet) {
        Widget item(String label, VoidCallback go) => ListTile(
          title: Text(label),
          onTap: () {
            Navigator.pop(sheet);
            go();
          },
        );
        return SafeArea(
          // a phone on its side is lower than the entries
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (_online && one) item(t.openSession, () => a.open(l, w)),
                if (w.session case final id? when _online && one && !project)
                  item(
                    webString(WebKey.renameSess, t.localeName),
                    () => _sessionMenu(w, id, w.title ?? '', open: true),
                  ),
                item(t.markRead, () {
                  for (final w in ws) {
                    a.markRead(l, w);
                  }
                }),
                if (_online && project) ...[
                  if (a.setIcon case final set?)
                    item(t.setIcon, () => set(l, w)),
                  if (a.removeIcon case final remove? when w.icon != null)
                    item(t.removeIcon, () => remove(l, w)),
                ],
                if (a.close case final close?
                    when _online &&
                        one &&
                        w.agent != null &&
                        l.has(Feature.sideBySide))
                  item(
                    webString(WebKey.agentClose, t.localeName),
                    () => close(l, w),
                  ),
              ],
            ),
          ),
        );
      },
    );
  }

  int _unread(HostWindow w) => widget.unread.of(widget.link.host.id, w);

  /// `!` when one of [ws] waits, else their unread replies; null when there is nothing to say.
  Widget? _badge(NbColors c, List<HostWindow> ws) {
    if (ws.any((w) => w.pending == true)) {
      return _Badge('!', c.accent, c.background);
    }
    final n = ws.fold(0, (n, w) => n + _unread(w));
    return n > 0 ? _Badge('$n', c.primary, c.primaryFg) : null;
  }

  String _lastOf(AppLocalizations t, HostWindow w) => switch (w.last) {
    null => '',
    final m =>
      m.role == LastMessageRole.user ? '${t.youPrefix}${m.text}' : m.text,
  };

  @override
  Widget build(BuildContext context) {
    final open = _open;
    return Opacity(
      key: ValueKey('dim-${_first.port}'),
      opacity: _online ? 1 : 0.5,
      child: ProfileStrip(
        colour: widget.strip,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _project(context, open),
            AnimatedSize(
              duration: still(context)
                  ? Duration.zero
                  : const Duration(milliseconds: 200),
              curve: Curves.easeOutCubic,
              alignment: Alignment.topCenter,
              child: open
                  ? _children(context)
                  : const SizedBox(width: double.infinity),
            ),
          ],
        ),
      ),
    );
  }

  Widget _project(BuildContext context, bool open) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final lang = Localizations.localeOf(context).languageCode;
    final ws = widget.windows, folder = folderOf(_first.root);
    // the chat that spoke last says it for the project
    final w = ws.reduce(
      (a, b) => (b.last?.at ?? 0) > (a.last?.at ?? 0) ? b : a,
    );
    final last = _lastOf(t, w), title = w.title ?? t.untitled;
    return InkWell(
      onTap: ws.length > 1
          ? _toggle
          : _online
          ? () => widget.actions.open(widget.link, _first)
          : null,
      onLongPress: () => _menu(ws, project: true),
      child: Padding(
        padding: EdgeInsets.fromLTRB(16, 10, _folds ? 0 : 16, 10),
        child: Row(
          children: [
            SizedBox.square(
              dimension: 54,
              child: Stack(
                children: [
                  rowAvatar(
                    c,
                    widget.link,
                    widget.icons,
                    _first.address,
                    _first.icon,
                    _first.provider,
                  ),
                  if (ws.any((w) => w.busy == true))
                    Positioned(
                      right: 0,
                      bottom: 0,
                      child: Container(
                        width: 14,
                        height: 14,
                        decoration: BoxDecoration(
                          color: c.accent,
                          shape: BoxShape.circle,
                          border: Border.all(color: c.paneBg, width: 2),
                        ),
                      ),
                    ),
                ],
              ),
            ),
            const SizedBox(width: 14),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          folder,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            fontSize: 17,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                      ),
                      if (w.last?.time case final at? when !open) ...[
                        const SizedBox(width: 8),
                        Text(
                          rowTime(at, widget.clock(), lang),
                          style: TextStyle(fontSize: 13, color: c.mutedFg),
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 3),
                  Row(
                    children: [
                      Expanded(
                        // unfolded, its chats speak for themselves
                        child: open
                            ? Text(
                                _first.root,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 15,
                                  color: c.mutedFg,
                                ),
                              )
                            : Text.rich(
                                TextSpan(
                                  children: [
                                    TextSpan(
                                      text: last.isEmpty ? title : '$title: ',
                                      style: TextStyle(color: c.primary),
                                    ),
                                    if (last.isNotEmpty) TextSpan(text: last),
                                  ],
                                ),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 15,
                                  color: c.mutedFg,
                                ),
                              ),
                      ),
                      if (!open) ?_badge(c, ws),
                    ],
                  ),
                ],
              ),
            ),
            if (_folds)
              Semantics(
                expanded: open,
                child: IconButton(
                  tooltip: batchTemplate(BatchKey.projSessionsOf, lang, [
                    folder,
                  ]),
                  constraints: const BoxConstraints.tightFor(
                    width: 48,
                    height: 48,
                  ),
                  onPressed: _toggle,
                  icon: AnimatedRotation(
                    turns: open ? 0.5 : 0,
                    duration: still(context)
                        ? Duration.zero
                        : const Duration(milliseconds: 200),
                    child: Icon(Icons.expand_more, color: c.mutedFg),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _children(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final lang = Localizations.localeOf(context).languageCode;
    final now = widget.clock();
    final kinds = {for (final w in widget.windows) w.provider};
    // an agent is named only beside one of another kind
    String named(String? title, HostWindow w) => [
      title == null || title.isEmpty ? t.untitled : title,
      if (kinds.length > 1) providerName(w.provider),
    ].join(' · ');
    final live = {for (final w in widget.link.windows) ?w.session};
    final earlier = [
      for (final e in _sessions ?? const <(SessionRow, HostWindow)>[])
        if (!live.contains(e.$1.id)) e,
    ];
    final shown = _all ? earlier : earlier.take(_earlierShown);
    final tappable = _online && _starting == null;
    return Padding(
      // the line runs down from the middle of the picture
      padding: const EdgeInsets.only(left: 43, bottom: 6),
      child: DecoratedBox(
        decoration: BoxDecoration(
          border: Border(left: BorderSide(color: c.border)),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            for (final w in widget.windows)
              _Leaf(
                key: ValueKey('chat-${w.key}'),
                dot: w.busy == true ? c.accent : c.success,
                title: named(w.title, w),
                detail: _lastOf(t, w),
                time: switch (w.last?.time) {
                  final at? => rowTime(at, now, lang),
                  null => null,
                },
                badge: _badge(c, [w]),
                onTap: _online
                    ? () => widget.actions.open(widget.link, w)
                    : null,
                onLongPress: () => _menu([w]),
              ),
            if (_besides) ...[
              for (final (s, w) in shown)
                _Leaf(
                  key: ValueKey('earlier-${s.id}'),
                  title: named(s.title, w),
                  colour: c.mutedFg,
                  time: _starting == s.id
                      ? t.startingProject
                      : rowTime(
                          DateTime.fromMillisecondsSinceEpoch(s.at.toInt()),
                          now,
                          lang,
                        ),
                  onTap: tappable ? () => _beside(w, s.id) : null,
                  onLongPress: tappable
                      ? () => _sessionMenu(w, s.id, s.title, open: false)
                      : null,
                ),
              if (shown.length < earlier.length)
                _Leaf(
                  key: const ValueKey('earlier-all'),
                  title: batchTemplate(BatchKey.projMore, lang, [
                    '${earlier.length}',
                  ]),
                  colour: c.primary,
                  onTap: () => setState(() => _all = true),
                ),
              if (_failed)
                _Leaf(
                  key: const ValueKey('earlier-failed'),
                  title: webString(
                    WebKey.sessFail,
                    lang,
                  ).replaceFirst(RegExp(r'[:：]\s*$'), ''),
                  colour: c.destructive,
                  onTap: () {
                    setState(() => _failed = false);
                    _read();
                  },
                ),
              _Leaf(
                key: const ValueKey('session-new'),
                title: webString(WebKey.projNewSess, lang),
                colour: c.primary,
                time: _starting == 'new' ? t.startingProject : null,
                onTap: tappable ? () => _beside(_first, null) : null,
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// A row under a project: a chat, an earlier session, or what adds to them.
class _Leaf extends StatelessWidget {
  const _Leaf({
    super.key,
    required this.title,
    this.dot,
    this.colour,
    this.detail = '',
    this.time,
    this.badge,
    required this.onTap,
    this.onLongPress,
  });

  final String title, detail;

  /// An open chat's dot; none for the rest.
  final Color? dot;
  final Color? colour;
  final String? time;
  final Widget? badge;
  final VoidCallback? onTap, onLongPress;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    return InkWell(
      onTap: onTap,
      onLongPress: onLongPress,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 48),
        child: Padding(
          // the titles stand under the project's name
          padding: const EdgeInsets.fromLTRB(16, 6, 16, 6),
          child: Row(
            children: [
              SizedBox(
                width: 24,
                child: dot == null
                    ? null
                    : Align(
                        alignment: Alignment.centerLeft,
                        child: Icon(Icons.circle, size: 9, color: dot),
                      ),
              ),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 15,
                        color: colour ?? c.foreground,
                      ),
                    ),
                    if (detail.isNotEmpty)
                      Text(
                        detail,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 13, color: c.mutedFg),
                      ),
                  ],
                ),
              ),
              if (time case final time?) ...[
                const SizedBox(width: 8),
                Text(time, style: TextStyle(fontSize: 13, color: c.mutedFg)),
              ],
              ?badge,
            ],
          ),
        ),
      ),
    );
  }
}

/// A row's picture: the folder's when there is one, else the agent's letter. [address] fetches it; none (a folder with no
/// window): only a picture this phone already has.
Widget rowAvatar(
  NbColors c,
  HostLink link,
  ProjectIcons icons,
  AgentAddress? address,
  String? icon,
  AgentProvider provider,
) => ProjectIconAvatar(
  icons: icons,
  link: link,
  address: address,
  icon: icon,
  size: 54,
  semanticLabel: providerName(provider),
  badge: ProviderBadge(
    letter: providerLetter(provider),
    size: 20,
    fill: c.muted,
    fg: c.foreground,
    ring: c.paneBg,
  ),
  fallback: Container(
    alignment: Alignment.center,
    decoration: BoxDecoration(color: c.muted, shape: BoxShape.circle),
    child: Text(
      providerLetter(provider),
      style: TextStyle(
        fontSize: 21,
        fontWeight: FontWeight.w600,
        color: c.foreground,
      ),
    ),
  ),
);

class _Badge extends StatelessWidget {
  const _Badge(this.text, this.fill, this.fg);

  final String text;
  final Color fill, fg;

  @override
  Widget build(BuildContext context) => Container(
    margin: const EdgeInsets.only(left: 8),
    padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
    constraints: const BoxConstraints(minWidth: 22),
    decoration: BoxDecoration(
      color: fill,
      borderRadius: BorderRadius.circular(11),
    ),
    child: Text(
      text,
      textAlign: TextAlign.center,
      style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: fg),
    ),
  );
}
