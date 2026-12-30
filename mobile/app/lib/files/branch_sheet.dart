// The two choices over the changed files, as sheets: whose changes show (this folder, a worktree or a local branch, as
// the web's GitBranch.tsx lists them, with a branch's Switch) and what they are compared with (ChangesPanel.tsx's Show).
import 'package:flutter/material.dart';
import 'package:nb_protocol/nb_protocol.dart'
    show
        GitSwitchAnswer,
        GitSwitchError,
        GitSwitchRefusal,
        GitSwitched,
        Source,
        SourceKind,
        VcsBranch,
        VcsRepoDiff;

import '../chat/window_tab.dart';
import '../comments/strings.g.dart';
import '../l10n/app_localizations.dart';
import '../theme.dart';
import 'text_file_screen.dart' show ErrorRetry;

/// The server's word for the base the branch came from, whichever it finds.
const ownBase = 'BASE';

/// More rows than this get a search field.
const _searchFrom = 8;

Future<T?> _sheet<T>(BuildContext context, Widget child) {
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

/// The source picked, [switched] when the folder has just moved to another branch; null when nothing was.
Future<({Source source, bool switched})?> showBranchSheet(
  BuildContext context,
  WindowTab tab,
  String shown,
) => _sheet(context, BranchSheet(tab: tab, shown: shown));

/// The base picked for [d]: a branch, [ownBase], or '' for what is not committed; null when nothing was.
Future<String?> showCompareSheet(BuildContext context, VcsRepoDiff d) {
  final lang = Localizations.localeOf(context).languageCode;
  final at = d.uncommitted
      ? ''
      : d.base == d.detected
      ? ownBase
      : d.base;
  String whole(String b) => batchTemplate(BatchKey.vcsWholeBranch, lang, [b]);
  final rows = [
    if (d.live) ('', webString(WebKey.vcsUncommitted, lang)),
    if (d.detected case final b?) (ownBase, whole(b)),
    for (final b in d.candidates)
      if (b != d.detected) (b, whole(b)),
  ];
  return _sheet(
    context,
    _PickFrame(
      title: webString(WebKey.vcsCompare, lang),
      search: rows.length > _searchFrom,
      builder: (context, q) => [
        for (final (id, label) in rows)
          if (label.toLowerCase().contains(q))
            _PickRow(
              key: ValueKey('compare-$id'),
              label: label,
              selected: id == at,
              onTap: () => Navigator.of(context).pop(id),
            ),
      ],
    ),
  );
}

class BranchSheet extends StatefulWidget {
  const BranchSheet({super.key, required this.tab, required this.shown});
  final WindowTab tab;

  /// The id of the source on screen.
  final String shown;

  @override
  State<BranchSheet> createState() => _BranchSheetState();
}

class _BranchSheetState extends State<BranchSheet> {
  List<Source>? _sources;

  /// Each source's marks, a moment after the list: they cost the host several git calls a branch.
  Map<String, VcsBranch> _marks = const {};
  bool _failed = false;

  /// The branch asking "switch?", what git said to it, and whether the answer is on its way.
  String? _ask;
  ({String lead, String? detail})? _refused;
  bool _going = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final repository = widget.tab.repository;
    setState(() => _failed = false);
    repository.branches().then((l) {
      if (mounted) setState(() => _marks = {for (final b in l) b.id: b});
    }, onError: (Object _) {}); // the list is usable without its marks
    List<Source>? sources;
    try {
      sources = await repository.sources();
    } on Object {
      sources = null;
    }
    if (!mounted) return;
    setState(() {
      _sources = sources;
      _failed = sources == null;
    });
  }

  Future<void> _switch(Source s) async {
    setState(() {
      _going = true;
      _refused = null;
    });
    GitSwitchAnswer? answer;
    try {
      answer = await widget.tab.repository.switchBranch(s.ref);
    } on Object {
      answer = null;
    }
    if (!mounted) return;
    if (answer is GitSwitched) {
      Navigator.of(context).pop((source: _sources!.first, switched: true));
      return;
    }
    setState(() {
      _going = false;
      _refused = _refusal(answer is GitSwitchRefusal ? answer : null);
    });
  }

  ({String lead, String? detail}) _refusal(GitSwitchRefusal? r) {
    final lang = Localizations.localeOf(context).languageCode;
    return (
      lead: webString(switch (r?.error) {
        GitSwitchError.busy => WebKey.vcsSwitchBusy,
        GitSwitchError.git => WebKey.vcsSwitchGit,
        GitSwitchError.unknownBranch => WebKey.vcsSwitchGone,
        GitSwitchError.timeout => WebKey.vcsSwitchTimeout,
        _ => WebKey.vcsSwitchFailed,
      }, lang),
      detail: r?.error == GitSwitchError.git ? r?.detail : null,
    );
  }

  Widget _row(BuildContext context, Source s) {
    final lang = Localizations.localeOf(context).languageCode;
    final m = _marks[s.id];
    final marks = [
      if (m?.base != null) '↑${m!.ahead}',
      if (m?.dirty == true) webString(WebKey.vcsDirtyMark, lang),
      if (m?.busy == true) webString(WebKey.vcsAgentHere, lang),
    ];
    final here = s.kind == SourceKind.checkout;
    return _PickRow(
      key: ValueKey('source-${s.id}'),
      label: here && s.ref.isEmpty
          ? webString(WebKey.gitDetached, lang)
          : s.label,
      detail: marks.isEmpty ? null : marks.join(' · '),
      selected: s.id == widget.shown,
      onTap: () => Navigator.of(context).pop((source: s, switched: false)),
      action: s.kind != SourceKind.branch
          ? null
          : OutlinedButton(
              onPressed: _going
                  ? null
                  : () => setState(() {
                      _ask = s.id;
                      _refused = null;
                    }),
              child: Text(
                webString(WebKey.vcsSwitch, lang),
                semanticsLabel: batchTemplate(BatchKey.vcsSwitchTip, lang, [
                  s.label,
                ]),
              ),
            ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final lang = Localizations.localeOf(context).languageCode;
    final sources = _sources;
    return _PickFrame(
      search: (sources?.length ?? 0) > _searchFrom,
      builder: (context, q) {
        if (_failed) {
          return [
            Padding(
              padding: const EdgeInsets.all(24),
              child: ErrorRetry(message: t.fileUnreadable, onRetry: _load),
            ),
          ];
        }
        if (sources == null) {
          return const [
            Padding(
              padding: EdgeInsets.all(24),
              child: Center(child: CircularProgressIndicator()),
            ),
          ];
        }
        return [
          for (final (kind, title) in [
            (SourceKind.checkout, WebKey.vcsThisFolder),
            (SourceKind.worktree, WebKey.vcsWorktrees),
            (SourceKind.branch, WebKey.vcsBranches),
          ])
            if ([
                  for (final s in sources)
                    if (s.kind == kind &&
                        (kind == SourceKind.checkout ||
                            s.label.toLowerCase().contains(q)))
                      s,
                ]
                case final rows when rows.isNotEmpty) ...[
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 12, 16, 2),
                child: Text(
                  webString(title, lang),
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                    color: c.mutedFg,
                  ),
                ),
              ),
              for (final s in rows)
                if (s.id == _ask)
                  _SwitchAsk(
                    key: ValueKey('ask-${s.id}'),
                    branch: s.label,
                    refused: _refused,
                    onCancel: _going ? null : () => setState(() => _ask = null),
                    onSwitch: _going ? null : () => _switch(s),
                  )
                else
                  _row(context, s),
            ],
        ];
      },
    );
  }
}

/// The question in the branch's place: what a switch does, git's refusal, Cancel and Switch (held while it runs).
class _SwitchAsk extends StatefulWidget {
  const _SwitchAsk({
    super.key,
    required this.branch,
    required this.refused,
    required this.onCancel,
    required this.onSwitch,
  });
  final String branch;
  final ({String lead, String? detail})? refused;
  final VoidCallback? onCancel, onSwitch;

  @override
  State<_SwitchAsk> createState() => _SwitchAskState();
}

class _SwitchAskState extends State<_SwitchAsk> {
  @override
  void initState() {
    super.initState();
    _reveal();
  }

  @override
  void didUpdateWidget(_SwitchAsk old) {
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
    final lang = Localizations.localeOf(context).languageCode;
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
            batchTemplate(BatchKey.vcsSwitchQ, lang, [widget.branch]),
            style: TextStyle(
              fontSize: 14,
              fontWeight: FontWeight.w600,
              color: c.foreground,
            ),
          ),
          const SizedBox(height: 4),
          Text(
            webString(WebKey.vcsSwitchNote, lang),
            style: TextStyle(fontSize: 12, color: c.mutedFg),
          ),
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
            children: [
              TextButton(
                onPressed: widget.onCancel,
                child: Text(webString(WebKey.cancel, lang)),
              ),
              FilledButton(
                onPressed: widget.onSwitch,
                child: Text(webString(WebKey.vcsSwitch, lang)),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// A sheet of rows with a search field over a long list; [builder] gets what is typed, in lower case.
class _PickFrame extends StatefulWidget {
  const _PickFrame({this.title, required this.search, required this.builder});
  final String? title;
  final bool search;
  final List<Widget> Function(BuildContext context, String q) builder;

  @override
  State<_PickFrame> createState() => _PickFrameState();
}

class _PickFrameState extends State<_PickFrame> {
  String _q = '';

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final lang = Localizations.localeOf(context).languageCode;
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
              if (widget.search)
                Padding(
                  padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
                  child: TextField(
                    onChanged: (q) =>
                        setState(() => _q = q.trim().toLowerCase()),
                    textInputAction: TextInputAction.search,
                    decoration: InputDecoration(
                      isDense: true,
                      hintText: webString(WebKey.vcsFindBranch, lang),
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

class _PickRow extends StatelessWidget {
  const _PickRow({
    super.key,
    required this.label,
    this.detail,
    required this.selected,
    required this.onTap,
    this.action,
  });
  final String label;
  final String? detail;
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
                        style: TextStyle(fontSize: 14, color: c.foreground),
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
