import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import 'package:nb_channel/nb_channel.dart';
import 'package:nb_protocol/nb_protocol.dart' show ProfileTag;

import '../l10n/app_localizations.dart';
import '../comments/strings.g.dart';
import '../chat/chat_header.dart' show providerLetter;
import '../store/project_icons.dart';
import '../store/unread.dart';
import '../theme.dart';
import '../ui/paper.dart';
import '../ui/time.dart';
import 'host_link.dart';
import 'profiles.dart';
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

/// One group per paired host, its windows as rows; with two or more profiles (issue 776) one per profile instead.
class HostsList extends StatelessWidget {
  const HostsList({
    super.key,
    required this.links,
    required this.unread,
    required this.icons,
    required this.onOpen,
    required this.onForget,
    required this.onMarkRead,
    this.onOpenRecent,
    this.onRename,
    this.onRefresh,
    this.onSetIcon,
    this.onRemoveIcon,
    this.clock = DateTime.now,
  });

  final Iterable<HostLink> links;

  /// The badges: the windows' unread counts, none for a chat just read here.
  final Unread unread;

  /// The project pictures fetched so far.
  final ProjectIcons icons;
  final void Function(HostLink link, HostWindow w) onOpen;
  final void Function(HostLink link) onForget;

  /// Mark read in a row's menu.
  final void Function(HostLink link, HostWindow w) onMarkRead;

  /// A tap on a recent folder with no window (issue 750).
  final void Function(HostLink link, HostRecent r)? onOpenRecent;

  /// Long-press on a host row.
  final void Function(HostLink link)? onRename;

  /// Pull to refresh; the indicator stays until this completes.
  final Future<void> Function()? onRefresh;

  /// Set icon / Remove icon in a row's menu; the first is offered for a host that knows project pictures, the second
  /// for a window that has one.
  final void Function(HostLink link, HostWindow w)? onSetIcon, onRemoveIcon;
  final DateTime Function() clock;

  (Color, String?) _state(AppLocalizations t, NbColors c, HostLink l) =>
      switch (l.state) {
        LinkState.online => (c.success, null),
        LinkState.connecting => (c.mutedFg, t.connecting),
        LinkState.offline => (
          c.mutedFg,
          l.lastSeen == null
              ? t.offline
              : t.offlineSeen(ago(t, clock().difference(l.lastSeen!))),
        ),
        LinkState.unpaired => (c.destructive, t.unpaired),
      };

  Widget _session(
    HostLink l,
    HostWindow w, {
    bool nested = false,
    String? computer,
    bool strips = false,
  }) => _SessionRow(
    icons: icons,
    link: l,
    window: w,
    nested: nested,
    computer: computer,
    strip: strips ? w.profile?.colour : null,
    online: l.state == LinkState.online,
    unread: unread.of(l.host.id, w),
    now: clock(),
    onOpen: () => onOpen(l, w),
    onSetIcon: onSetIcon == null ? null : () => onSetIcon!(l, w),
    onRemoveIcon: onRemoveIcon == null || w.icon == null
        ? null
        : () => onRemoveIcon!(l, w),
    onMarkRead: () => onMarkRead(l, w),
  );

  Widget _recent(
    HostLink l,
    HostRecent r, {
    String? computer,
    bool strips = false,
  }) => _RecentRow(
    icons: icons,
    link: l,
    recent: r,
    computer: computer,
    strip: strips ? r.profile?.colour : null,
    online: l.state == LinkState.online && onOpenRecent != null,
    starting: l.starting(r),
    now: clock(),
    onOpen: () => onOpenRecent?.call(l, r),
  );

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final all = links.toList();
    // issue 776: with two or more profiles the groups are the profiles', across computers; else one card per computer
    final byProfile = profileCount(all) >= 2;
    final rows = <Widget>[
      if (byProfile)
        ..._profileGroups(context, t, c, all)
      else
        for (final l in all) _hostCard(t, c, l),
    ];
    final list = ListView(
      // an empty or short list can still be pulled
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.only(bottom: 8),
      children: rows,
    );
    final refresh = onRefresh;
    return refresh == null
        ? list
        : RefreshIndicator(onRefresh: refresh, child: list);
  }

  // the web's paper card (.nb-card): the computer and its windows, the paper between computers
  Widget _hostCard(AppLocalizations t, NbColors c, HostLink l) {
    final (dot, status) = _state(t, c, l);
    final group = <Widget>[];
    group.add(
      ListTile(
        onLongPress: onRename == null ? null : () => onRename!(l),
        leading: Icon(Icons.circle, size: 10, color: dot),
        title: Text(
          l.host.label,
          style: const TextStyle(fontWeight: FontWeight.w600),
        ),
        subtitle: status == null ? null : Text(status),
        trailing: l.state == LinkState.unpaired
            ? TextButton(
                onPressed: () => onForget(l),
                child: Text(webString(WebKey.remoteForget, t.localeName)),
              )
            : null,
      ),
    );
    if (l.state != LinkState.unpaired) {
      group.addAll(_noWindows(t, c, l));
      for (final e in groupWindows(l.windows)) {
        group.add(_session(l, e.window, nested: e.nested));
      }
      for (final r in l.recent) {
        group.add(_recent(l, r));
      }
    }
    return PaperCard(
      key: ValueKey('host-card-${l.host.id}'),
      child: Column(children: group),
    );
  }

  /// What stands for a computer's windows while it has none: two skeleton rows while it connects, "No open windows" once
  /// online, naming the [computer] where the list names computers.
  List<Widget> _noWindows(
    AppLocalizations t,
    NbColors c,
    HostLink l, {
    String? computer,
  }) => [
    if (l.windows.isEmpty && l.state == LinkState.connecting) ...const [
      _SkeletonRow(),
      _SkeletonRow(),
    ],
    if (l.windows.isEmpty && l.state == LinkState.online)
      Padding(
        padding: const EdgeInsets.fromLTRB(56, 0, 16, 12),
        child: Text(
          computer == null ? t.noWindows : '${t.noWindows} · $computer',
          style: TextStyle(color: c.mutedFg),
        ),
      ),
  ];

  /// A slim line of the computers' states above the groups, where the groups no longer say them: only with two or more
  /// computers, or one that is not online (a lone computer online has nothing to say).
  Widget? _computersLine(AppLocalizations t, NbColors c, List<HostLink> all) {
    if (all.length < 2 && all.every((l) => l.state == LinkState.online)) {
      return null;
    }
    return Padding(
      key: const ValueKey('computers-line'),
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
      child: Wrap(
        spacing: 16,
        runSpacing: 2,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          for (final l in all)
            InkWell(
              onLongPress: onRename == null ? null : () => onRename!(l),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(Icons.circle, size: 8, color: _state(t, c, l).$1),
                  const SizedBox(width: 6),
                  Text(l.host.label, style: const TextStyle(fontSize: 13)),
                  if (_state(t, c, l).$2 case final s?) ...[
                    const SizedBox(width: 6),
                    Text(s, style: TextStyle(fontSize: 13, color: c.mutedFg)),
                  ],
                  if (l.state == LinkState.unpaired)
                    TextButton(
                      onPressed: () => onForget(l),
                      child: Text(webString(WebKey.remoteForget, t.localeName)),
                    ),
                ],
              ),
            ),
        ],
      ),
    );
  }

  List<Widget> _profileGroups(
    BuildContext context,
    AppLocalizations t,
    NbColors c,
    List<HostLink> all,
  ) {
    final entries = <_Entry>[
      for (final l in all)
        if (l.state != LinkState.unpaired) ...[
          for (final e in groupWindows(l.windows))
            (link: l, window: e.window, recent: null, nested: e.nested),
          for (final r in l.recent)
            (link: l, window: null, recent: r, nested: false),
        ],
    ];
    final many = all.length >= 2;
    final line = _computersLine(t, c, all);
    return [
      ?line,
      // a computer with no windows has no rows in the groups: its placeholder stands above them, as in its own card
      for (final l in all)
        if (_noWindows(t, c, l, computer: many ? l.host.label : null)
            case final none when none.isNotEmpty)
          PaperCard(
            key: ValueKey('host-empty-${l.host.id}'),
            child: Padding(
              padding: const EdgeInsets.only(top: 12),
              child: Column(children: none),
            ),
          ),
      for (final g in groupByProfile(
        entries,
        (e) => e.window?.profile ?? e.recent?.profile,
      ))
        PaperCard(
          key: ValueKey('profile-group-${g.profile?.name.toLowerCase() ?? ''}'),
          child: Column(
            children: [
              if (g.profile case final p?) _groupHead(c, p, g.rows),
              for (final e in g.rows)
                if (e.window case final w?)
                  _session(
                    e.link,
                    w,
                    nested: e.nested,
                    computer: many ? e.link.host.label : null,
                    strips: true,
                  )
                else
                  _recent(
                    e.link,
                    e.recent!,
                    computer: many ? e.link.host.label : null,
                    strips: true,
                  ),
            ],
          ),
        ),
    ];
  }

  /// A group's head: the profile's mark (its picture from the first window that has one) and name.
  Widget _groupHead(NbColors c, ProfileTag p, List<_Entry> rows) {
    final from = rows.where((e) => e.window?.profile?.icon != null).firstOrNull;
    final tag = from?.window?.profile ?? p;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 2),
      child: Row(
        children: [
          ProfileMark(
            tag: tag,
            size: 20,
            icons: icons,
            link: from?.link,
            address: from?.window?.address,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              p.name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontWeight: FontWeight.w600),
            ),
          ),
        ],
      ),
    );
  }
}

/// A row of the profile list: a window, or a recent folder with none.
typedef _Entry = ({
  HostLink link,
  HostWindow? window,
  HostRecent? recent,
  bool nested,
});

/// A host's row as the list shows it (epic 383 phase 3): `nested` for a folder's later agents, kept under its first.
typedef WindowEntry = ({HostWindow window, bool nested});

/// A folder's agents together, in the order the first of each came.
List<WindowEntry> groupWindows(List<HostWindow> ws) {
  final placed = <HostWindow>{};
  final out = <WindowEntry>[];
  for (final w in ws) {
    if (placed.contains(w)) continue;
    final same = ws
        .where((x) => x.root == w.root && !placed.contains(x))
        .toList();
    for (final (i, x) in same.indexed) {
      placed.add(x);
      out.add((window: x, nested: i > 0));
    }
  }
  return out;
}

/// A grey placeholder for a window of a host that is still connecting.
class _SkeletonRow extends StatelessWidget {
  const _SkeletonRow();

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    Widget bar(double factor) => FractionallySizedBox(
      widthFactor: factor,
      alignment: Alignment.centerLeft,
      child: Container(
        height: 12,
        decoration: BoxDecoration(
          color: c.muted,
          borderRadius: BorderRadius.circular(6),
        ),
      ),
    );
    return Padding(
      key: const ValueKey('skeleton-row'),
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
      child: Row(
        children: [
          Container(
            width: 54,
            height: 54,
            decoration: BoxDecoration(color: c.muted, shape: BoxShape.circle),
          ),
          const SizedBox(width: 14),
          Expanded(
            child: Column(
              children: [bar(0.7), const SizedBox(height: 10), bar(0.45)],
            ),
          ),
        ],
      ),
    );
  }
}

/// A row's picture: the folder's when there is one, else the agent's letter. [address] fetches it; none (a folder with no
/// window): only a picture this phone already has.
Widget _avatar(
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

/// A recent folder with no window (issue 750), dimmed under the host's windows: a tap asks the computer to open it.
class _RecentRow extends StatelessWidget {
  const _RecentRow({
    required this.link,
    required this.icons,
    required this.recent,
    required this.online,
    required this.starting,
    required this.now,
    required this.onOpen,
    this.computer,
    this.strip,
  });

  final HostLink link;
  final ProjectIcons icons;
  final HostRecent recent;

  /// The computer's name, where the list names it (two or more computers), and the profile colour of the strip
  /// (two or more profiles).
  final String? computer, strip;
  final bool online, starting;
  final DateTime now;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final r = recent;
    final at = r.at > 0
        ? DateTime.fromMillisecondsSinceEpoch(r.at.toInt())
        : null;
    return Opacity(
      key: ValueKey('recent-${r.root}'),
      opacity: starting ? 1 : 0.5,
      child: InkWell(
        onTap: online && !starting ? onOpen : null,
        child: ProfileStrip(
          colour: strip,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
            child: Row(
              children: [
                _avatar(c, link, icons, null, r.icon, r.provider),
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
                              computer == null
                                  ? folderOf(r.root)
                                  : '${folderOf(r.root)} · $computer',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontSize: 17,
                                fontWeight: FontWeight.w500,
                              ),
                            ),
                          ),
                          if (at != null) ...[
                            const SizedBox(width: 8),
                            Text(
                              rowTime(
                                at,
                                now,
                                Localizations.localeOf(context).languageCode,
                              ),
                              style: TextStyle(fontSize: 13, color: c.mutedFg),
                            ),
                          ],
                        ],
                      ),
                      const SizedBox(height: 3),
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              starting ? t.startingProject : t.notOpen,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 15, color: c.mutedFg),
                            ),
                          ),
                          if (starting)
                            const SizedBox.square(
                              dimension: 16,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            ),
                        ],
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _SessionRow extends StatelessWidget {
  const _SessionRow({
    required this.link,
    required this.icons,
    required this.window,
    required this.online,
    required this.unread,
    required this.now,
    required this.onOpen,
    required this.onMarkRead,
    this.nested = false,
    this.computer,
    this.strip,
    this.onSetIcon,
    this.onRemoveIcon,
  });

  /// The computer's name, where the list names it (two or more computers), and the profile colour of the strip
  /// (two or more profiles).
  final String? computer, strip;
  final HostLink link;
  final ProjectIcons icons;
  final HostWindow window;
  final bool online;

  /// a folder's later agent, under its first
  final bool nested;
  final int unread;
  final DateTime now;
  final VoidCallback onOpen, onMarkRead;
  final VoidCallback? onSetIcon, onRemoveIcon;

  Future<void> _menu(BuildContext context) {
    final t = AppLocalizations.of(context);
    return showModalBottomSheet<void>(
      context: context,
      builder: (sheet) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (online)
              ListTile(
                title: Text(t.openSession),
                onTap: () {
                  Navigator.pop(sheet);
                  onOpen();
                },
              ),
            ListTile(
              title: Text(t.markRead),
              onTap: () {
                Navigator.pop(sheet);
                onMarkRead();
              },
            ),
            if (online && onSetIcon != null)
              ListTile(
                title: Text(t.setIcon),
                onTap: () {
                  Navigator.pop(sheet);
                  onSetIcon!();
                },
              ),
            if (online && onRemoveIcon != null)
              ListTile(
                title: Text(t.removeIcon),
                onTap: () {
                  Navigator.pop(sheet);
                  onRemoveIcon!();
                },
              ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final lang = Localizations.localeOf(context).languageCode;
    final w = window;
    final last = w.last;
    final folder = computer == null
        ? folderOf(w.root)
        : '${folderOf(w.root)} · $computer';
    return Opacity(
      key: ValueKey('dim-${w.port}'),
      opacity: online ? 1 : 0.5,
      child: InkWell(
        onTap: online ? onOpen : null,
        onLongPress: () => _menu(context),
        child: ProfileStrip(
          colour: strip,
          child: Padding(
            padding: EdgeInsets.fromLTRB(nested ? 40 : 16, 10, 16, 10),
            child: Row(
              children: [
                SizedBox.square(
                  dimension: 54,
                  child: Stack(
                    children: [
                      _avatar(c, link, icons, w.address, w.icon, w.provider),
                      if (w.busy == true)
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
                              w.title ?? t.untitled,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontSize: 17,
                                fontWeight: FontWeight.w500,
                              ),
                            ),
                          ),
                          if (last?.time case final at?) ...[
                            const SizedBox(width: 8),
                            Text(
                              rowTime(at, now, lang),
                              style: TextStyle(fontSize: 13, color: c.mutedFg),
                            ),
                          ],
                        ],
                      ),
                      const SizedBox(height: 3),
                      // the folder names the window, as a messenger names the sender in a group
                      Row(
                        children: [
                          Expanded(
                            child: Text.rich(
                              TextSpan(
                                children: [
                                  TextSpan(
                                    text: last == null ? folder : '$folder: ',
                                    style: TextStyle(color: c.primary),
                                  ),
                                  if (last != null)
                                    TextSpan(
                                      text: last.role == LastMessageRole.user
                                          ? '${t.youPrefix}${last.text}'
                                          : last.text,
                                    ),
                                ],
                              ),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 15, color: c.mutedFg),
                            ),
                          ),
                          if (w.pending == true)
                            _Badge('!', c.accent, c.background)
                          else if (unread > 0)
                            _Badge('$unread', c.primary, c.primaryFg),
                        ],
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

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
