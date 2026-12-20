// The floating header of a phone chat: a back button, a pill with the session (avatar, name; under it what the session is
// doing), the count of background tasks and the context ring. It floats over the feed, which scrolls under it.
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';

import 'package:nb_protocol/nb_protocol.dart' show AgentProvider;

import '../comments/strings.g.dart';
import '../l10n/app_localizations.dart';
import '../theme.dart';
import '../ui/nb_icon.dart';
import '../hosts/profiles.dart';
import '../hosts/project_icon.dart';
import '../tasks/tasks_sheet.dart';
import 'context_sheet.dart' show contextColor;
import 'profile_sheet.dart';
import 'session_state.dart';
import 'window_tab.dart';

/// The avatar letter of a provider: `claude` C, `codex` X, `omp` O, else `?`.
String providerLetter(AgentProvider? provider) => switch (provider) {
  AgentProvider.claude => 'C',
  AgentProvider.codex => 'X',
  AgentProvider.omp => 'O',
  AgentProvider.$unknown || null => '?',
};

/// The web's level of a limit meter (web/src/plugins/stats/Meters.tsx): 0 below 60%, 1 (warn) from 60%, 2 (hot) from 85%.
int meterLevel(num pct) => pct >= 85
    ? 2
    : pct >= 60
    ? 1
    : 0;

/// The fill of a limit meter at [utilization]: primary, accent (warn) or destructive (hot), by [meterLevel].
Color meterFill(NbColors c, num utilization) =>
    [c.primary, c.accent, c.destructive][meterLevel(utilization)];

class ChatHeader extends StatelessWidget {
  const ChatHeader({
    super.key,
    required this.tab,
    this.onTapTitle,
    this.onTapRing,
    this.actions = const [],
  });

  final WindowTab tab;
  final VoidCallback? onTapTitle;

  /// Tapping the context ring (the context sheet); null leaves the ring inert.
  final VoidCallback? onTapRing;
  final List<Widget> actions;

  /// The height of the header with its margins (the feed keeps this much clear at its top).
  static const extent = 56.0;
  static const _size = 40.0;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: tab,
    builder: (context, _) => _pill(context),
  );

  /// The window's profile, whenever it has one: its mark and name in a border that is the profile's colour where the
  /// phone sees two or more profiles, the neutral one otherwise (as the desktop's chip). A tap opens the profile sheet.
  Widget _chip(BuildContext context, NbColors c) => ListenableBuilder(
    listenable: tab.links ?? tab.connection.link,
    builder: (_, _) {
      final p = tab.connection.window?.profile;
      if (p == null) return const SizedBox.shrink();
      final links = tab.links?.all ?? [tab.connection.link];
      final border = profileCount(links) >= 2
          ? profileColour(p.colour, c.border).withValues(alpha: 0.45)
          : c.border;
      final shape = StadiumBorder(side: BorderSide(color: border));
      void open() => showProfileSheet(context, tab, p);
      return Padding(
        key: const ValueKey('profile-chip'),
        padding: const EdgeInsets.only(left: 8),
        child: Tooltip(
          message: webString(
            WebKey.profMenu,
            Localizations.localeOf(context).languageCode,
          ),
          // the pill's whole height takes the tap (the header's slop adds the rest of 48 dp); the chip keeps its look
          child: GestureDetector(
            key: const ValueKey('profile-chip-target'),
            behavior: HitTestBehavior.opaque,
            onTap: open,
            child: SizedBox(
              height: _size,
              child: Center(
                child: Material(
                  type: MaterialType.transparency,
                  shape: shape,
                  child: InkWell(
                    customBorder: shape,
                    onTap: open,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 6,
                        vertical: 3,
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          ProfileMark(
                            tag: p,
                            size: 16,
                            icons: tab.stores.icons,
                            link: tab.connection.link,
                            address: tab.connection.address,
                          ),
                          const SizedBox(width: 5),
                          ConstrainedBox(
                            constraints: const BoxConstraints(maxWidth: 90),
                            child: Text(
                              p.name,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 12, color: c.mutedFg),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    },
  );

  Widget _pill(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final f = tab.windowState.feed;
    final ctx = tab.windowState.stats?.stats.context;
    // without a live link the avatar and the ring dim; the ring keeps the last value
    final live = tab.connection.state == TabState.open;
    final shape = StadiumBorder(side: BorderSide(color: c.border));
    final fill = c.popover.withValues(alpha: 0.92);
    final content = MediaQuery.withClampedTextScaling(
      maxScaleFactor: 1.3,
      child: Row(
        children: [
          const SizedBox(width: 6),
          Opacity(
            opacity: live ? 1 : 0.5,
            child: SizedBox(
              width: 28,
              height: 28,
              child: Stack(
                clipBehavior: Clip.none,
                children: [
                  ListenableBuilder(
                    listenable: tab.connection.link,
                    builder: (_, _) => ProjectIconAvatar(
                      icons: tab.stores.icons,
                      link: tab.connection.link,
                      address: tab.connection.address,
                      icon: tab.connection.window?.icon,
                      size: 28,
                      semanticLabel: providerName(
                        tab.windowState.capabilities?.provider,
                      ),
                      badge: ProviderBadge(
                        letter: providerLetter(
                          tab.windowState.capabilities?.provider,
                        ),
                        size: 13,
                        fill: c.muted,
                        fg: c.foreground,
                        ring: c.popover,
                      ),
                      fallback: Container(
                        width: 28,
                        height: 28,
                        alignment: Alignment.center,
                        decoration: BoxDecoration(
                          color: c.muted,
                          shape: BoxShape.circle,
                        ),
                        child: Text(
                          providerLetter(
                            tab.windowState.capabilities?.provider,
                          ),
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w600,
                            color: c.foreground,
                          ),
                        ),
                      ),
                    ),
                  ),
                  if (live && tab.windowState.busy)
                    Positioned(
                      right: -1,
                      bottom: -1,
                      child: Container(
                        key: const ValueKey('busy-dot'),
                        width: 9,
                        height: 9,
                        decoration: BoxDecoration(
                          color: c.accent,
                          shape: BoxShape.circle,
                          border: Border.all(color: c.popover, width: 1.5),
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  f.title ?? t.untitled,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w600,
                    height: 1.15,
                    color: c.foreground,
                  ),
                ),
                StateLine(tab: tab),
              ],
            ),
          ),
          _chip(context, c),
          const SizedBox(width: 12),
        ],
      ),
    );
    return Padding(
      padding: const EdgeInsets.fromLTRB(8, 8, 8, 8),
      child: _VerticalSlop(
        slop: (48 - _size) / 2,
        child: SizedBox(
          height: _size,
          child: Row(
            children: [
              Material(
                color: fill,
                shape: const CircleBorder(),
                child: Tooltip(
                  message: MaterialLocalizations.of(context).backButtonTooltip,
                  child: InkWell(
                    customBorder: const CircleBorder(),
                    onTap: () => Navigator.of(context).maybePop(),
                    child: Container(
                      width: _size,
                      height: _size,
                      alignment: Alignment.center,
                      decoration: ShapeDecoration(
                        shape: CircleBorder(side: BorderSide(color: c.border)),
                      ),
                      child: NbIcon(NbGlyph.back, color: c.foreground),
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Material(
                  color: fill,
                  shape: shape,
                  clipBehavior: Clip.antiAlias,
                  child: onTapTitle == null
                      ? content
                      : InkWell(onTap: onTapTitle, child: content),
                ),
              ),
              TasksIndicator(tab: tab, fill: fill),
              if (tab.windowState.capabilities != null || ctx != null) ...[
                const SizedBox(width: 8),
                ContextRing(
                  pct: ctx?.pct,
                  dimmed: !live,
                  onTap: onTapRing,
                  fill: fill,
                ),
              ],
              if (actions.isNotEmpty) ...[
                const SizedBox(width: 8),
                Material(
                  color: fill,
                  shape: shape,
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(minWidth: _size),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: actions,
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// Takes a touch up to [slop] above or below its child as one at the child's nearest edge: the header's controls take
/// taps 48 dp tall without growing.
class _VerticalSlop extends SingleChildRenderObjectWidget {
  const _VerticalSlop({required this.slop, super.child});
  final double slop;

  @override
  RenderObject createRenderObject(BuildContext context) =>
      _RenderVerticalSlop(slop);

  @override
  void updateRenderObject(BuildContext context, _RenderVerticalSlop r) =>
      r.slop = slop;
}

class _RenderVerticalSlop extends RenderProxyBox {
  _RenderVerticalSlop(this.slop);
  double slop;

  @override
  bool hitTest(BoxHitTestResult result, {required Offset position}) {
    final y = position.dy;
    if (y < -slop || y >= size.height + slop) return false;
    return super.hitTest(
      result,
      position: Offset(position.dx, y.clamp(0, size.height - 0.5)),
    );
  }
}

/// The pill's second line. It ticks once a second while the agent works, for the elapsed time.
class StateLine extends StatefulWidget {
  const StateLine({super.key, required this.tab});
  final WindowTab tab;

  @override
  State<StateLine> createState() => _StateLineState();
}

class _StateLineState extends State<StateLine> {
  Timer? _tick;
  Duration? _every;

  @override
  void initState() {
    super.initState();
    widget.tab.connection.link.addListener(_relink);
  }

  @override
  void didUpdateWidget(StateLine old) {
    super.didUpdateWidget(old);
    if (old.tab.connection.link != widget.tab.connection.link) {
      old.tab.connection.link.removeListener(_relink);
      widget.tab.connection.link.addListener(_relink);
    }
  }

  // the link reconnecting or giving up changes the line (connecting…, seen N min ago) without the tab saying anything
  void _relink() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    widget.tab.connection.link.removeListener(_relink);
    _tick?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final tab = widget.tab;
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final locale = Localizations.localeOf(context).languageCode;
    // a second for the elapsed time of a turn, half a minute for "seen N min ago"
    final every = tab.connection.state == TabState.open && tab.windowState.busy
        ? const Duration(seconds: 1)
        : tab.connection.state == TabState.offline
        ? const Duration(seconds: 30)
        : null;
    if (every != _every) {
      _tick?.cancel();
      _every = every;
      _tick = every == null
          ? null
          : Timer.periodic(every, (_) {
              if (mounted) setState(() {});
            });
    }
    return Text(
      sessionLine(t, tab, tab.windowState.clock(), locale),
      key: const ValueKey('state-line'),
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: TextStyle(
        fontSize: 11,
        height: 1.15,
        color: sessionActive(tab) ? c.accent : c.mutedFg,
      ),
    );
  }
}

/// The context in use as a 40 dp ring with its percent inside: primary, accent from 70 %, the danger colour from 90 %.
/// Dimmed (and still showing the last value) without a live link.
class ContextRing extends StatelessWidget {
  const ContextRing({
    super.key,
    required this.pct,
    required this.dimmed,
    required this.onTap,
    required this.fill,
  });

  /// The context in use in percent; null when the window reports none (the ring is then empty).
  final num? pct;
  final bool dimmed;
  final VoidCallback? onTap;
  final Color fill;

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final shown = pct?.clamp(0, 100).round();
    return Semantics(
      container: true,
      button: onTap != null,
      onTap: onTap,
      label: shown == null ? t.contextTitle : '${t.contextTitle} $shown%',
      child: ExcludeSemantics(
        child: Tooltip(
          message: t.contextTitle,
          child: Opacity(
            opacity: dimmed ? 0.5 : 1,
            child: Material(
              color: fill,
              shape: const CircleBorder(),
              child: InkWell(
                customBorder: const CircleBorder(),
                onTap: onTap,
                child: SizedBox.square(
                  dimension: ChatHeader._size,
                  child: CustomPaint(
                    key: const ValueKey('context-ring'),
                    painter: _RingPainter(
                      fraction: (shown ?? 0) / 100,
                      color: contextColor(c, pct ?? 0),
                      track: c.border,
                    ),
                    child: Center(
                      child: Text(
                        shown == null ? '–' : '$shown',
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w600,
                          color: c.foreground,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _RingPainter extends CustomPainter {
  const _RingPainter({
    required this.fraction,
    required this.color,
    required this.track,
  });
  final double fraction;
  final Color color, track;

  @override
  void paint(Canvas canvas, Size size) {
    const w = 3.0;
    final rect = (Offset.zero & size).deflate(w / 2 + 1);
    final p = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = w
      ..strokeCap = StrokeCap.round;
    canvas.drawArc(rect, 0, 6.2832, false, p..color = track);
    if (fraction > 0) {
      canvas.drawArc(rect, -1.5708, 6.2832 * fraction, false, p..color = color);
    }
  }

  @override
  bool shouldRepaint(_RingPainter o) =>
      o.fraction != fraction || o.color != color || o.track != track;
}
