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
import '../ui/pick_sheet.dart';
import 'text_file_screen.dart' show ErrorRetry;

/// The server's word for the base the branch came from, whichever it finds.
const ownBase = 'BASE';

/// The source picked, [switched] when the folder has just moved to another branch; null when nothing was.
Future<({Source source, bool switched})?> showBranchSheet(
  BuildContext context,
  WindowTab tab,
  String shown,
) => showPickSheet(context, BranchSheet(tab: tab, shown: shown));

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
  return showPickSheet(
    context,
    PickFrame(
      title: webString(WebKey.vcsCompare, lang),
      search: rows.length > pickSearchFrom
          ? webString(WebKey.vcsFindBranch, lang)
          : null,
      builder: (context, q) => [
        for (final (id, label) in rows)
          if (label.toLowerCase().contains(q))
            PickRow(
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
    return PickRow(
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
    return PickFrame(
      search: (sources?.length ?? 0) > pickSearchFrom
          ? webString(WebKey.vcsFindBranch, lang)
          : null,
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
                  PickAsk(
                    key: ValueKey('ask-${s.id}'),
                    title: batchTemplate(BatchKey.vcsSwitchQ, lang, [s.label]),
                    note: webString(WebKey.vcsSwitchNote, lang),
                    refused: _refused,
                    actions: [
                      TextButton(
                        onPressed: _going
                            ? null
                            : () => setState(() => _ask = null),
                        child: Text(webString(WebKey.cancel, lang)),
                      ),
                      FilledButton(
                        onPressed: _going ? null : () => _switch(s),
                        child: Text(webString(WebKey.vcsSwitch, lang)),
                      ),
                    ],
                  )
                else
                  _row(context, s),
            ],
        ];
      },
    );
  }
}
