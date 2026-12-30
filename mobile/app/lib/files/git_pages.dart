// The Files pane's Changes and Log tabs: the changed files of this folder, a worktree or a branch, and the branch's commits with each
// commit's files. A file opens its diff full screen (`DiffScreen`).
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:nb_protocol/nb_protocol.dart'
    show
        Source,
        SourceKind,
        VcsCommit,
        VcsCommitDetail,
        VcsFile,
        VcsFileStatus,
        VcsPatch,
        VcsRepoDiff;

import '../chat/window_tab.dart';
import '../comments/strings.g.dart';
import '../l10n/app_localizations.dart';
import '../theme.dart';
import '../ui/insets.dart';
import 'branch_sheet.dart';
import 'diff_screen.dart';
import 'git.dart';
import 'repository.dart';
import '../ui/paper.dart';
import 'text_file_screen.dart' show ErrorRetry;

Color statusColor(NbColors c, VcsFileStatus status) => switch (status) {
  VcsFileStatus.a => c.success,
  VcsFileStatus.d => c.destructive,
  VcsFileStatus.r => c.link,
  _ => c.accent,
};

void openDiff(
  BuildContext context,
  WindowTab tab,
  VcsFile file,
  Future<VcsPatch> Function() load, {
  String? ref,
}) => Navigator.of(context, rootNavigator: true).push(
  MaterialPageRoute<void>(
    builder: (_) => DiffScreen(tab: tab, file: file, load: load, ref: ref),
  ),
);

/// A file row: its status letter, name over folder, and the lines added and removed.
class GitFileRow extends StatelessWidget {
  const GitFileRow({super.key, required this.file, required this.onTap});
  final VcsFile file;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    final i = file.path.lastIndexOf('/');
    final name = file.path.substring(i + 1);
    final dir = i < 0 ? null : file.path.substring(0, i);
    return ListTile(
      dense: true,
      visualDensity: VisualDensity.compact,
      leading: SizedBox(
        width: 16,
        child: Text(
          file.letter,
          textAlign: TextAlign.center,
          style: TextStyle(
            fontFamily: 'monospace',
            fontWeight: FontWeight.w700,
            color: statusColor(c, file.status),
          ),
        ),
      ),
      title: Text(name, maxLines: 1, overflow: TextOverflow.ellipsis),
      subtitle: dir == null
          ? null
          : Text(
              dir,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(color: c.mutedFg, fontSize: 12),
            ),
      trailing: file.binary
          ? null
          : Text.rich(
              TextSpan(
                children: [
                  TextSpan(
                    text: '+${file.add ?? 0} ',
                    style: TextStyle(color: c.success),
                  ),
                  TextSpan(
                    text: '−${file.del ?? 0}',
                    style: TextStyle(color: c.destructive),
                  ),
                ],
              ),
              style: const TextStyle(fontFamily: 'monospace', fontSize: 11),
            ),
      onTap: onTap,
    );
  }
}

String failText(AppLocalizations t, FilesError e) => e.outside
    ? t.fileOutside
    : e.missing
    ? t.fileNotFound
    : t.fileUnreadable;

class ChangesPage extends StatefulWidget {
  const ChangesPage({super.key, required this.tab, required this.onSwitched});
  final WindowTab tab;

  /// The folder has moved to another branch.
  final VoidCallback onSwitched;

  @override
  State<ChangesPage> createState() => _ChangesPageState();
}

class _ChangesPageState extends State<ChangesPage> {
  VcsRepoDiff? _changes;
  bool _loaded = false;
  FilesError? _error;
  int _turn = -1;

  /// Whose changes show; null: this folder's.
  Source? _source;

  /// The branch picked to compare with; null: the remembered choice.
  String? _picked;

  /// The base the source came from, known once its changes were read.
  String? _detected;

  /// The latest read: an earlier one's answer is for another source or base.
  int _asked = 0;

  String? get _src => _source?.id;
  String? get _base =>
      _picked ?? (widget.tab.stores.wholeBranch.on ? ownBase : null);

  @override
  void initState() {
    super.initState();
    _turn = widget.tab.windowState.feed.turnSeq;
    widget.tab.addListener(_tabChanged);
    _load();
  }

  @override
  void dispose() {
    widget.tab.removeListener(_tabChanged);
    super.dispose();
  }

  /// A turn ended: the agent may have changed files.
  void _tabChanged() {
    if (widget.tab.windowState.feed.turnSeq != _turn) {
      _turn = widget.tab.windowState.feed.turnSeq;
      _load(quiet: true);
    }
  }

  Future<void> _load({bool quiet = false}) async {
    final mine = ++_asked;
    if (!quiet) setState(() => _error = null);
    VcsRepoDiff? changes;
    FilesError? error;
    try {
      changes = await widget.tab.repository.changes(src: _src, base: _base);
    } on FilesError catch (e) {
      error = e;
    } on Object {
      error = FilesError(null);
    }
    if (!mounted || mine != _asked) return;
    setState(() {
      _loaded = true;
      // a failed refresh keeps what was shown
      if (error == null) {
        _changes = changes;
        _detected = changes?.detected;
      }
      _error = error;
    });
  }

  /// Reads what was just picked: another choice's files never show under its name.
  void _reload() {
    _changes = null;
    _loaded = false;
    _load();
  }

  Future<void> _pickBranch() async {
    final p = await showBranchSheet(context, widget.tab, _src ?? 'here');
    if (p == null || !mounted) return;
    _source = p.source.kind == SourceKind.checkout ? null : p.source;
    _picked = null;
    _detected = null;
    _reload();
    if (p.switched) widget.onSwitched();
  }

  Future<void> _pickBase(VcsRepoDiff d) async {
    final b = await showCompareSheet(context, d);
    if (b == null || !mounted) return;
    final own = b.isEmpty || b == ownBase;
    _picked = own ? null : b;
    // a branch with no folder has no uncommitted work to choose instead
    if (own && d.live) {
      unawaited(widget.tab.stores.wholeBranch.choose(b == ownBase));
    }
    _reload();
  }

  String _compared(String lang) {
    final ch = _changes;
    final live = _source?.kind != SourceKind.branch;
    final base = ch != null
        ? ch.base
        : _picked ?? (_base != null || !live ? _detected : null);
    if (base != null) return batchTemplate(BatchKey.vcsAgainst, lang, [base]);
    if (ch == null && (_base != null || !live)) return '…';
    return webString(live ? WebKey.vcsUncommitted : WebKey.vcsNoBase, lang);
  }

  /// The two choices, side by side while both fit.
  Widget _choices(String lang) {
    final ch = _changes;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
      child: Wrap(
        spacing: 8,
        runSpacing: 4,
        children: [
          _Choice(
            key: const ValueKey('pick-branch'),
            icon: Icons.account_tree_outlined,
            label:
                _source?.label ??
                (ch == null
                    ? webString(WebKey.vcsThisFolder, lang)
                    : ch.branch ?? webString(WebKey.gitDetached, lang)),
            marked: _source != null,
            onTap: _pickBranch,
          ),
          _Choice(
            key: const ValueKey('pick-base'),
            label: _compared(lang),
            onTap: ch == null ? null : () => _pickBase(ch),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final lang = Localizations.localeOf(context).languageCode;
    final ch = _changes;
    Widget body;
    if (!_loaded) {
      body = const Center(child: CircularProgressIndicator());
    } else if (_error != null && ch == null) {
      body = Center(
        child: ErrorRetry(
          // the source picked is gone: its folder or branch was removed meanwhile
          message: _source != null && _error!.status == 400
              ? webString(WebKey.vcsSwitchGone, lang)
              : failText(t, _error!),
          onRetry: _load,
        ),
      );
    } else if (ch == null) {
      body = Center(child: Text(webString(WebKey.vcsNoRepo, lang)));
    } else {
      // the file rows ask for what this list shows, whatever is picked by the time one is tapped
      final src = _src, base = _base, ref = _source?.ref;
      final lead = <Widget>[
        for (final note in [
          if (_error != null) webString(WebKey.vcsFailed, lang),
          if (ch.unrelated)
            batchTemplate(BatchKey.vcsUnrelated, lang, [ch.base ?? '']),
          if (ch.truncated)
            batchTemplate(BatchKey.vcsCut, lang, [ch.files.length]),
        ])
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
            child: Text(note, style: TextStyle(color: c.accent, fontSize: 12)),
          ),
        if (ch.files.isEmpty && !ch.unrelated)
          Padding(
            padding: const EdgeInsets.all(24),
            child: Center(child: Text(webString(WebKey.vcsNoChanges, lang))),
          ),
      ];
      // the files are built as they scroll
      body = ListView.builder(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: EdgeInsets.only(bottom: bottomRoom(context)),
        itemCount: lead.length + ch.files.length,
        itemBuilder: (context, i) {
          if (i < lead.length) return lead[i];
          final at = i - lead.length, f = ch.files[at];
          // the files are one card, a piece a row
          return PaperCard(
            first: at == 0,
            last: at == ch.files.length - 1,
            child: GitFileRow(
              file: f,
              onTap: () => openDiff(
                context,
                widget.tab,
                f,
                () =>
                    widget.tab.repository.changePatch(f, src: src, base: base),
                ref: ref,
              ),
            ),
          );
        },
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (!_loaded || _error != null || ch != null) _choices(lang),
        Expanded(
          child: RefreshIndicator(
            onRefresh: () => _load(quiet: true),
            child: body,
          ),
        ),
      ],
    );
  }
}

/// A choice over the changed files: what is picked, and a tap for the others. [marked]: not this folder's own.
class _Choice extends StatelessWidget {
  const _Choice({
    super.key,
    this.icon,
    required this.label,
    this.marked = false,
    required this.onTap,
  });
  final IconData? icon;
  final String label;
  final bool marked;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    final color = marked ? c.accent : c.foreground;
    return Semantics(
      button: true,
      child: Material(
        color: c.card,
        shape: StadiumBorder(side: BorderSide(color: c.border)),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 40),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(12, 4, 8, 4),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (icon != null) ...[
                    Icon(icon, size: 16, color: color),
                    const SizedBox(width: 6),
                  ],
                  Flexible(
                    child: Text(
                      label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 13, color: color),
                    ),
                  ),
                  Icon(Icons.expand_more, size: 18, color: c.mutedFg),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

String when(BuildContext context, num seconds) {
  final d = DateTime.fromMillisecondsSinceEpoch((seconds * 1000).toInt());
  return '${MaterialLocalizations.of(context).formatShortDate(d)} '
      '${MaterialLocalizations.of(context).formatTimeOfDay(TimeOfDay.fromDateTime(d), alwaysUse24HourFormat: true)}';
}

class LogPage extends StatefulWidget {
  const LogPage({super.key, required this.tab});
  final WindowTab tab;

  @override
  State<LogPage> createState() => _LogPageState();
}

class _LogPageState extends State<LogPage> {
  List<VcsCommit>? _commits;
  bool _more = false;
  FilesError? _error;
  int _turn = -1;

  @override
  void initState() {
    super.initState();
    _turn = widget.tab.windowState.feed.turnSeq;
    widget.tab.addListener(_tabChanged);
    _load();
  }

  @override
  void dispose() {
    widget.tab.removeListener(_tabChanged);
    super.dispose();
  }

  void _tabChanged() {
    if (widget.tab.windowState.feed.turnSeq != _turn) {
      _turn = widget.tab.windowState.feed.turnSeq;
      _load();
    }
  }

  Future<void> _load() async {
    List<VcsCommit>? commits;
    bool more = false;
    FilesError? error;
    try {
      final r = await widget.tab.repository.log();
      commits = r.commits;
      more = r.more;
    } on FilesError catch (e) {
      error = e;
    } on Object {
      error = FilesError(null);
    }
    if (!mounted) return;
    setState(() {
      if (error == null) {
        _commits = commits;
        _more = more;
      }
      _error = error;
    });
  }

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final lang = Localizations.localeOf(context).languageCode;
    final commits = _commits;
    Widget body;
    if (_error != null && commits == null) {
      body = Center(
        child: ErrorRetry(message: failText(t, _error!), onRetry: _load),
      );
    } else if (commits == null) {
      body = const Center(child: CircularProgressIndicator());
    } else if (commits.isEmpty) {
      body = Center(child: Text(webString(WebKey.vcsNoCommits, lang)));
    } else {
      final lead = _error == null ? 0 : 1;
      // the commits are built as they scroll
      body = ListView.builder(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: EdgeInsets.only(bottom: bottomRoom(context)),
        itemCount: lead + commits.length + (_more ? 1 : 0),
        itemBuilder: (context, i) {
          if (i < lead) {
            return Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
              child: Text(
                webString(WebKey.vcsFailed, lang),
                style: TextStyle(color: c.accent, fontSize: 12),
              ),
            );
          }
          if (i - lead >= commits.length) {
            return Padding(
              padding: const EdgeInsets.all(12),
              child: Center(
                child: Text(
                  batchTemplate(BatchKey.vcsLogCut, lang, [commits.length]),
                  style: TextStyle(color: c.mutedFg, fontSize: 12),
                ),
              ),
            );
          }
          final at = i - lead, k = commits[at];
          return PaperCard(
            first: at == 0,
            last: at == commits.length - 1,
            child: ListTile(
              dense: true,
              title: Text(
                k.subject,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
              ),
              subtitle: Text(
                [
                  k.short,
                  k.author,
                  when(context, k.at),
                  for (final r in k.refs)
                    if (!r.endsWith('/HEAD'))
                      r.replaceFirst('HEAD -> ', '').replaceFirst('tag: ', ''),
                ].join(' · '),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(color: c.mutedFg, fontSize: 12),
              ),
              onTap: () => Navigator.of(context).push(
                MaterialPageRoute<void>(
                  builder: (_) => CommitPage(tab: widget.tab, commit: k),
                ),
              ),
            ),
          );
        },
      );
    }
    return RefreshIndicator(onRefresh: _load, child: body);
  }
}

/// A commit: its message and its files; a file opens its diff.
class CommitPage extends StatefulWidget {
  const CommitPage({super.key, required this.tab, required this.commit});
  final WindowTab tab;
  final VcsCommit commit;

  @override
  State<CommitPage> createState() => _CommitPageState();
}

class _CommitPageState extends State<CommitPage> {
  VcsCommitDetail? _detail;
  FilesError? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() => _error = null);
    VcsCommitDetail? detail;
    FilesError? error;
    try {
      detail = await widget.tab.repository.commit(widget.commit.sha);
    } on FilesError catch (e) {
      error = e;
    } on Object {
      error = FilesError(null);
    }
    if (!mounted) return;
    setState(() {
      _detail = detail;
      _error = error;
    });
  }

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final d = _detail;
    return Scaffold(
      appBar: AppBar(
        title: Text(
          widget.commit.short,
          style: const TextStyle(fontFamily: 'monospace', fontSize: 16),
        ),
      ),
      body: Paper(
        child: _error != null
            ? Center(
                child: ErrorRetry(
                  message: failText(t, _error!),
                  onRetry: _load,
                ),
              )
            : d == null
            ? const Center(child: CircularProgressIndicator())
            : ListView.builder(
                padding: EdgeInsets.only(bottom: bottomRoom(context)),
                itemCount: 2 + d.files.length,
                itemBuilder: (context, i) {
                  if (i == 0) {
                    return Padding(
                      padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
                      child: Text(
                        d.message,
                        style: const TextStyle(fontSize: 14),
                      ),
                    );
                  }
                  if (i == 1) {
                    return Padding(
                      padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                      child: Text(
                        '${d.sha.substring(0, 7)} · ${d.author} · ${when(context, d.at)}',
                        style: TextStyle(color: c.mutedFg, fontSize: 12),
                      ),
                    );
                  }
                  final at = i - 2, f = d.files[at];
                  return PaperCard(
                    first: at == 0,
                    last: at == d.files.length - 1,
                    child: GitFileRow(
                      file: f,
                      onTap: () => openDiff(
                        context,
                        widget.tab,
                        f,
                        () => widget.tab.repository.commitPatch(d.sha, f),
                        ref: d.sha.substring(0, 7),
                      ),
                    ),
                  );
                },
              ),
      ),
    );
  }
}
