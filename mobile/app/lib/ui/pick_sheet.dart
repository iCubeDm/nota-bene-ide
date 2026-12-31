// A sheet to pick one row of a list: branches, what changes are compared with, sessions.
import 'package:flutter/material.dart';

import '../l10n/app_localizations.dart';
import '../theme.dart';

/// More rows than this get a search field.
const pickSearchFrom = 8;

/// Opens [child], a [PickFrame], over everything.
Future<T?> showPickSheet<T>(BuildContext context, Widget child) {
  final c = Theme.of(context).extension<NbColors>()!;
  return showModalBottomSheet<T>(
    context: context,
    useRootNavigator: true,
    isScrollControlled: true,
    useSafeArea: true,
    backgroundColor: c.popover,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
    ),
    builder: (_) => child,
  );
}

/// A sheet of rows with a search field over a long list; [builder] gets what is typed, in lower case.
class PickFrame extends StatefulWidget {
  const PickFrame({
    super.key,
    this.title,
    required this.search,
    required this.builder,
  });
  final String? title;

  /// The search field's hint; null for no field.
  final String? search;
  final List<Widget> Function(BuildContext context, String q) builder;

  @override
  State<PickFrame> createState() => _PickFrameState();
}

class _PickFrameState extends State<PickFrame> {
  String _q = '';

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final rows = widget.builder(context, _q);
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.only(
          bottom: MediaQuery.viewInsetsOf(context).bottom,
        ),
        child: ConstrainedBox(
          constraints: BoxConstraints(
            maxHeight: MediaQuery.sizeOf(context).height * 0.7,
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const SizedBox(height: 8),
              Center(
                child: Container(
                  width: 36,
                  height: 4,
                  decoration: BoxDecoration(
                    color: c.border,
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
              ),
              if (widget.title case final title?)
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 14, 16, 6),
                  child: Text(
                    title,
                    style: TextStyle(
                      fontSize: 17,
                      fontWeight: FontWeight.w600,
                      color: c.foreground,
                    ),
                  ),
                ),
              if (widget.search case final hint?)
                Padding(
                  padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
                  child: TextField(
                    onChanged: (q) =>
                        setState(() => _q = q.trim().toLowerCase()),
                    textInputAction: TextInputAction.search,
                    decoration: InputDecoration(
                      isDense: true,
                      hintText: hint,
                      prefixIcon: const Icon(Icons.search, size: 20),
                      border: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(22),
                      ),
                    ),
                  ),
                ),
              Flexible(
                child: SingleChildScrollView(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: rows.isNotEmpty
                        ? rows
                        : [
                            Padding(
                              padding: const EdgeInsets.all(24),
                              child: Center(child: Text(t.noMatches)),
                            ),
                          ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// A row of a [PickFrame]: its name over a detail, a check when it is the one in use, an action at its end.
class PickRow extends StatelessWidget {
  const PickRow({
    super.key,
    required this.label,
    this.detail,
    this.colour,
    required this.selected,
    required this.onTap,
    this.action,
  });
  final String label;
  final String? detail;

  /// The label's; the text's own without one.
  final Color? colour;
  final bool selected;
  final VoidCallback onTap;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    return Semantics(
      selected: selected,
      child: InkWell(
        onTap: onTap,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 48),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 12, 4),
            child: Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        label,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 14,
                          color: colour ?? c.foreground,
                        ),
                      ),
                      if (detail case final d?)
                        Text(
                          d,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 12, color: c.mutedFg),
                        ),
                    ],
                  ),
                ),
                if (selected) ...[
                  const SizedBox(width: 8),
                  Icon(Icons.check, size: 20, color: c.primary),
                ],
                if (action case final a?) ...[const SizedBox(width: 8), a],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// A question in its row's place: [note] says what a yes does, [refused] why the last one did not go.
class PickAsk extends StatefulWidget {
  const PickAsk({
    super.key,
    required this.title,
    this.note,
    this.refused,
    required this.actions,
  });
  final String title;
  final String? note;
  final ({String lead, String? detail})? refused;
  final List<Widget> actions;

  @override
  State<PickAsk> createState() => _PickAskState();
}

class _PickAskState extends State<PickAsk> {
  @override
  void initState() {
    super.initState();
    _reveal();
  }

  @override
  void didUpdateWidget(PickAsk old) {
    super.didUpdateWidget(old);
    if (widget.refused != old.refused) _reveal();
  }

  /// It is taller than the row it replaced: its buttons may be under the sheet's edge.
  void _reveal() => WidgetsBinding.instance.addPostFrameCallback((_) {
    if (mounted) {
      Scrollable.ensureVisible(
        context,
        alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtEnd,
      );
    }
  });

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    final refused = widget.refused;
    return Container(
      margin: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 6),
      decoration: BoxDecoration(
        color: c.muted,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            widget.title,
            style: TextStyle(
              fontSize: 14,
              fontWeight: FontWeight.w600,
              color: c.foreground,
            ),
          ),
          if (widget.note case final note?) ...[
            const SizedBox(height: 4),
            Text(note, style: TextStyle(fontSize: 12, color: c.mutedFg)),
          ],
          if (refused != null) ...[
            const SizedBox(height: 8),
            Semantics(
              liveRegion: true,
              child: Text(
                refused.lead,
                style: TextStyle(fontSize: 13, color: c.destructive),
              ),
            ),
            if (refused.detail case final d?)
              Text(
                d,
                style: TextStyle(
                  fontFamily: 'monospace',
                  fontSize: 12,
                  color: c.destructive,
                ),
              ),
          ],
          const SizedBox(height: 4),
          Wrap(
            alignment: WrapAlignment.end,
            spacing: 8,
            children: widget.actions,
          ),
        ],
      ),
    );
  }
}
