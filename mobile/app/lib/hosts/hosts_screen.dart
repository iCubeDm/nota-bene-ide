import 'package:flutter/material.dart';
import 'package:nb_channel/nb_channel.dart';
import 'package:nb_protocol/nb_protocol.dart' show ProfileTag;

import '../l10n/app_localizations.dart';
import '../comments/strings.g.dart';
import '../store/folds.dart';
import '../store/project_icons.dart';
import '../store/unread.dart';
import '../theme.dart';
import '../ui/insets.dart';
import '../ui/paper.dart';
import '../ui/time.dart';
import 'host_link.dart';
import 'profiles.dart';
import 'project_node.dart';
import 'project_icon.dart';

export 'project_node.dart' show folderOf, rowTime;

/// One card per paired host, its windows as rows; a host with two or more profiles groups them by profile inside its card.
class HostsList extends StatelessWidget {
  const HostsList({
    super.key,
    required this.links,
    this.head,
    required this.unread,
    required this.icons,
    required this.folds,
    required this.actions,
    required this.onForget,
    this.onOpenRecent,
    this.onRename,
    this.onRefresh,
    this.clock = DateTime.now,
  });

  final Iterable<HostLink> links;

  /// Over the computers.
  final Widget? head;

  /// The badges: the windows' unread counts, none for a chat just read here.
  final Unread unread;

  /// The project pictures fetched so far.
  final ProjectIcons icons;

  /// Which projects are unfolded.
  final Folds folds;

  /// What a project's rows do.
  final ProjectActions actions;
  final void Function(HostLink link) onForget;

  /// A tap on a recent folder with no window.
  final void Function(HostLink link, HostRecent r)? onOpenRecent;

  /// Long-press on a host row.
  final void Function(HostLink link)? onRename;

  /// Pull to refresh; the indicator stays until this completes.
  final Future<void> Function()? onRefresh;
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

  Widget _project(HostLink l, List<HostWindow> ws, {bool strips = false}) =>
      ProjectNode(
        key: ValueKey('project-${l.host.id}-${ws.first.root}'),
        link: l,
        windows: ws,
        icons: icons,
        unread: unread,
        folds: folds,
        strip: strips ? ws.first.profile?.colour : null,
        clock: clock,
        actions: actions,
      );

  Widget _recent(HostLink l, HostRecent r, {bool strips = false}) => _RecentRow(
    icons: icons,
    link: l,
    recent: r,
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
    final rows = [?head, for (final l in links) _hostCard(t, c, l)];
    final list = ListView(
      // an empty or short list can still be pulled
      physics: const AlwaysScrollableScrollPhysics(),
      padding: EdgeInsets.only(bottom: bottomRoom(context, 8)),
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
      final entries = <_Entry>[
        for (final ws in groupWindows(l.windows))
          (link: l, windows: ws, recent: null),
        for (final r in l.recent) (link: l, windows: const [], recent: r),
      ];
      // profiles are per computer: they group inside its card, and only when it has two or more
      final byProfile = profileCount([l]) >= 2;
      for (final g
          in byProfile
              ? groupByProfile(
                  entries,
                  (e) => e.windows.firstOrNull?.profile ?? e.recent?.profile,
                )
              : [(profile: null, rows: entries)]) {
        group.add(
          Column(
            key: byProfile
                ? ValueKey(
                    'profile-group-${l.host.id}-${g.profile?.name.toLowerCase() ?? ''}',
                  )
                : null,
            children: [
              if (g.profile case final p?) _groupHead(c, p, g.rows),
              for (final e in g.rows)
                if (e.recent case final r?)
                  _recent(l, r, strips: byProfile)
                else
                  _project(l, e.windows, strips: byProfile),
            ],
          ),
        );
      }
    }
    return PaperCard(
      key: ValueKey('host-card-${l.host.id}'),
      child: Column(children: group),
    );
  }

  /// What stands for a computer's windows while it has none: two skeleton rows while it connects, "No open windows" once
  /// online.
  List<Widget> _noWindows(AppLocalizations t, NbColors c, HostLink l) => [
    if (l.windows.isEmpty && l.state == LinkState.connecting) ...const [
      _SkeletonRow(),
      _SkeletonRow(),
    ],
    if (l.windows.isEmpty && l.state == LinkState.online)
      Padding(
        padding: const EdgeInsets.fromLTRB(56, 0, 16, 12),
        child: Text(t.noWindows, style: TextStyle(color: c.mutedFg)),
      ),
  ];

  /// A group's head: the profile's mark (its picture from the first window that has one) and name.
  Widget _groupHead(NbColors c, ProfileTag p, List<_Entry> rows) {
    final from = rows
        .where((e) => e.windows.firstOrNull?.profile?.icon != null)
        .firstOrNull;
    final tag = from?.windows.first.profile ?? p;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 2),
      child: Row(
        children: [
          ProfileMark(
            tag: tag,
            size: 20,
            icons: icons,
            link: from?.link,
            address: from?.windows.first.address,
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

/// A row of the profile list: a project with its windows, or a recent folder with none.
typedef _Entry = ({
  HostLink link,
  List<HostWindow> windows,
  HostRecent? recent,
});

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

/// A recent folder with no window, dimmed under the host's windows: a tap asks the computer to open it.
class _RecentRow extends StatelessWidget {
  const _RecentRow({
    required this.link,
    required this.icons,
    required this.recent,
    required this.online,
    required this.starting,
    required this.now,
    required this.onOpen,
    this.strip,
  });

  final HostLink link;
  final ProjectIcons icons;
  final HostRecent recent;

  /// The profile colour of the strip (two or more profiles on the computer).
  final String? strip;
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
                SizedBox.square(
                  dimension: 54,
                  child: rowAvatar(c, link, icons, null, r.icon, r.provider),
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
                              folderOf(r.root),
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
