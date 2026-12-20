// The profile sheet of a phone chat (a tap on the header's profile chip), the desktop chip's menu and Settings → Profiles'
// accounts in one: the window's Claude login with a pick of its others, then the profile's accounts by agent with their
// states and Use for a ChatGPT one. Adding and signing out need the computer's browser, so they stay on the desktop.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:nb_protocol/nb_protocol.dart'
    show AgentProvider, LoginRow, LoginUsage, ProfileTag;

import '../comments/strings.g.dart';
import '../files/repository.dart' show FilesError;
import '../hosts/project_icon.dart';
import '../l10n/app_localizations.dart';
import '../theme.dart';
import '../usage/format.dart' show percent;
import 'accounts.dart';
import 'window_sheet.dart' show resetWhen;
import 'window_tab.dart';

Future<void> showProfileSheet(
  BuildContext context,
  WindowTab tab,
  ProfileTag tag,
) {
  final c = Theme.of(context).extension<NbColors>()!;
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    backgroundColor: c.popover,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
    ),
    builder: (_) => ProfileSheet(tab: tab, tag: tag),
  );
}

class ProfileSheet extends StatefulWidget {
  const ProfileSheet({super.key, required this.tab, required this.tag});
  final WindowTab tab;
  final ProfileTag tag;

  @override
  State<ProfileSheet> createState() => _ProfileSheetState();
}

class _ProfileSheetState extends State<ProfileSheet> {
  ProfileAccounts? _accounts;
  List<OmpRow> _omp = const [];
  WindowLogins? _logins;
  bool _loading = true, _posting = false;
  String _error = '';

  WindowTab get _tab => widget.tab;
  String get _lang => Localizations.localeOf(context).languageCode;
  bool get _claude =>
      (_tab.windowState.capabilities?.provider ??
          _tab.connection.window?.provider) ==
      AgentProvider.claude;

  @override
  void initState() {
    super.initState();
    _load();
  }

  /// [route]'s JSON when it answered 200, else null; offline says so.
  Future<Object?> _json(String route) async {
    try {
      final r = await _tab.repository.get(route);
      return r.status == 200 ? jsonDecode(utf8.decode(r.body)) : null;
    } on FilesError catch (e) {
      if (e.status == null && e.cause == null && mounted) {
        _error = webString(WebKey.offline, _lang);
      }
    } on FormatException {
      // not JSON: nothing of it shows
    }
    return null;
  }

  Future<void> _load() async {
    final id = widget.tag.id;
    final (profiles, omp, logins) = await (
      _json('/system/profiles'),
      _json('/system/profiles/omp?id=${Uri.encodeQueryComponent(id)}'),
      _claude ? _json('/agent-logins') : Future<Object?>.value(),
    ).wait;
    if (!mounted) return;
    setState(() {
      _loading = false;
      _accounts = profileAccounts(profiles, id);
      _omp = ompRows(omp);
      _logins = windowLogins(logins);
    });
  }

  /// POSTs [body] to [route]; a refusal is said in the sheet, with [busy] for a busy agent. Reads the sheet again.
  Future<void> _post(
    String route,
    Map<String, Object?> body,
    WebKey busy,
  ) async {
    final lang = _lang;
    setState(() {
      _posting = true;
      _error = '';
    });
    String why = '';
    try {
      final r = await _tab.repository.write(
        'POST',
        route,
        headers: {'content-type': 'application/json'},
        body: utf8.encode(jsonEncode(body)),
      );
      if (r.status != 200) why = refusal(r, lang, busy);
    } on FilesError {
      why = webString(WebKey.offline, lang);
    }
    if (!mounted) return;
    setState(() {
      _posting = false;
      if (why.isNotEmpty) _error = webString(WebKey.switchFail, lang) + why;
    });
    await _load();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: _tab,
    builder: (context, _) {
      final t = AppLocalizations.of(context);
      final c = Theme.of(context).extension<NbColors>()!;
      final lang = _lang;
      final now = DateTime.now().millisecondsSinceEpoch;
      final label = TextStyle(
        fontSize: 12,
        fontWeight: FontWeight.w600,
        color: c.mutedFg,
      );
      final gap = const SizedBox(height: 16);
      final logins = _claude ? _logins : null;
      final current = logins?.logins
          .where((l) => l.id == logins.current)
          .firstOrNull;
      // a login signed out in Settings is no choice until a sign-in names it again
      final choices = [
        for (final l in logins?.logins ?? const <LoginRow>[])
          if (l.signedOut != true || l.id == logins!.current) l,
      ];
      final a = _accounts;
      final codex = a?.codex;
      final groups = [
        if (a != null && a.claude.isNotEmpty)
          (
            providerName(AgentProvider.claude),
            [
              for (final l in a.claude)
                _Account(
                  name: l.name.isEmpty
                      ? webString(WebKey.loginDefault, lang)
                      : l.name,
                  detail: _words([l.org, l.plan]),
                  login: l,
                  inUse: a.claudeInUse.contains(l.id),
                ),
            ],
          ),
        if (codex != null && codex.logins.isNotEmpty)
          (
            webString(WebKey.loginDefaultCodex, lang),
            [
              for (final l in codex.logins)
                _Account(
                  name: l.name.isEmpty
                      ? webString(WebKey.loginDefaultCodex, lang)
                      : l.name,
                  detail: _words([l.org, l.plan]),
                  login: l,
                  inUse: l.id == codex.current,
                  onUse: canUse(codex, l) && !_posting
                      ? () => _post('/system/profiles/codex/use', {
                          'id': widget.tag.id,
                          'login': l.id,
                        }, WebKey.codexBusy)
                      : null,
                  use: canUse(codex, l),
                ),
            ],
          ),
        if (_omp.isNotEmpty)
          (
            providerName(AgentProvider.omp),
            [
              for (final o in _omp)
                _Account(
                  name: o.label,
                  detail: _words([o.provider, o.detail]),
                  inUse: o.active,
                ),
            ],
          ),
      ];
      return SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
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
              const SizedBox(height: 14),
              Row(
                children: [
                  ProfileMark(
                    tag: widget.tag,
                    size: 28,
                    icons: _tab.stores.icons,
                    link: _tab.connection.link,
                    address: _tab.connection.address,
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      widget.tag.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 17,
                        fontWeight: FontWeight.w600,
                        color: c.foreground,
                      ),
                    ),
                  ),
                ],
              ),
              if (current != null) ...[
                gap,
                Text(t.profileThisWindow, style: label),
                const SizedBox(height: 4),
                for (final l in choices)
                  _LoginChoice(
                    key: ValueKey('window-login-${l.id}'),
                    name: l.name.isEmpty
                        ? webString(WebKey.loginDefault, lang)
                        : l.name,
                    detail: _words([l.org, l.plan, _reading(l, now, lang)]),
                    selected: l.id == logins!.current,
                    onTap:
                        choices.length > 1 &&
                            l.id != logins.current &&
                            !_posting &&
                            !_tab.windowState.busy
                        ? () => _post('/agent-logins', {
                            'login': l.id,
                          }, WebKey.vcsSwitchBusy)
                        : null,
                  ),
              ],
              if (groups.isNotEmpty) ...[
                gap,
                Text(t.profileAccounts, style: label),
                for (final (name, rows) in groups) ...[
                  const SizedBox(height: 8),
                  Text(
                    name.toUpperCase(),
                    style: TextStyle(
                      fontSize: 11,
                      letterSpacing: 0.4,
                      color: c.mutedFg,
                    ),
                  ),
                  for (final r in rows) _AccountRow(r, now: now, lang: lang),
                ],
              ],
              if (_loading) ...[
                gap,
                const Center(
                  child: SizedBox.square(
                    dimension: 20,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                ),
              ],
              if (_error.isNotEmpty) ...[
                const SizedBox(height: 12),
                Text(
                  _error,
                  key: const ValueKey('profile-error'),
                  style: TextStyle(fontSize: 13, color: c.destructive),
                ),
              ],
            ],
          ),
        ),
      );
    },
  );
}

String _words(List<String?> parts) => [
  for (final p in parts)
    if (p != null && p.isNotEmpty) p,
].join(' · ');

/// A login's readings as the desktop's window-login row shows them: `week 40% · 5h 12%`.
String _reading(LoginRow l, num now, String lang) {
  final u = l.usage;
  if (u == null) return '';
  final r = readingAt(u, now);
  return _words([
    if (r.week case final w?)
      '${webString(WebKey.week, lang)} ${percent(w / 100, lang)}',
    if (r.h5 case final h?)
      '${webString(WebKey.h5, lang)} ${percent(h / 100, lang)}',
  ]);
}

/// An account as a row shows it; [login] is null for one with no readings (omp's). [use]: it offers Use, which
/// [onUse] does (null while that is held).
class _Account {
  const _Account({
    required this.name,
    required this.detail,
    required this.inUse,
    this.login,
    this.use = false,
    this.onUse,
  });
  final String name, detail;
  final LoginRow? login;
  final bool inUse, use;
  final VoidCallback? onUse;
}

class _AccountRow extends StatelessWidget {
  const _AccountRow(this.a, {required this.now, required this.lang});
  final _Account a;
  final num now;
  final String lang;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    final state = accountState(a.login, a.inUse, now);
    final (String text, Color colour)? status = switch (state) {
      AccountState.signedOut => (
        webString(WebKey.accSignedOut, lang),
        c.mutedFg,
      ),
      AccountState.limit => (_limit(a.login?.usage), c.accent),
      AccountState.inUse => (webString(WebKey.accInUse, lang), c.success),
      null => null,
    };
    return ConstrainedBox(
      constraints: const BoxConstraints(minHeight: 48),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 6),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    a.name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 14, color: c.foreground),
                  ),
                  if (a.detail.isNotEmpty)
                    Text(
                      a.detail,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 12, color: c.mutedFg),
                    ),
                ],
              ),
            ),
            if (status case (final text, final colour)) ...[
              const SizedBox(width: 8),
              Container(
                width: 7,
                height: 7,
                decoration: BoxDecoration(
                  color: colour,
                  shape: BoxShape.circle,
                ),
              ),
              const SizedBox(width: 4),
              Text(text, style: TextStyle(fontSize: 12, color: colour)),
            ],
            if (a.use) ...[
              const SizedBox(width: 8),
              OutlinedButton(
                onPressed: a.onUse,
                child: Text(webString(WebKey.accUse, lang)),
              ),
            ],
          ],
        ),
      ),
    );
  }

  String _limit(LoginUsage? usage) {
    final end = limitEnd(usage, now);
    final when = end == null
        ? null
        : resetWhen(
            DateTime.fromMillisecondsSinceEpoch(
              end.toInt(),
            ).toUtc().toIso8601String(),
            DateTime.now(),
            lang,
          );
    return when == null
        ? batchString(BatchKey.accLimitBare, lang)
        : batchTemplate(BatchKey.accLimit, lang, [when]);
  }
}

/// One of the window's Claude logins: its name over its org, plan and readings, a check on the one it runs on.
class _LoginChoice extends StatelessWidget {
  const _LoginChoice({
    super.key,
    required this.name,
    required this.detail,
    required this.selected,
    required this.onTap,
  });
  final String name, detail;
  final bool selected;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    return Semantics(
      selected: selected,
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: onTap,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 48),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 6),
            child: Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                          color: c.foreground,
                        ),
                      ),
                      if (detail.isNotEmpty)
                        Text(
                          detail,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 12, color: c.mutedFg),
                        ),
                    ],
                  ),
                ),
                if (selected) Icon(Icons.check, size: 20, color: c.primary),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
