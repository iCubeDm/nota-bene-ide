// The window's profile's accounts as the window answers them (`/system/profiles`, `/system/profiles/omp`, `/agent-logins`)
// and an account's state as Settings → Profiles shows it (web/src/plugins/projects/Profiles.tsx). Each part is read
// apart: an older server lacks `folders` and `claudeInUse`, and a row it cannot read is left out.
import 'dart:convert';

import 'package:nb_channel/nb_channel.dart' show HttpAnswer;
import 'package:nb_protocol/nb_protocol.dart'
    show CodexLogins, LoginRow, LoginUsage;

import '../comments/strings.g.dart';

/// A profile's Claude logins with the ones its folders run on, and its ChatGPT accounts (null without Codex).
typedef ProfileAccounts = ({
  List<LoginRow> claude,
  Set<String> claudeInUse,
  CodexLogins? codex,
});

/// An omp account: its label, its provider's name and detail, and whether its sessions may be using it.
typedef OmpRow = ({String label, String provider, String? detail, bool active});

/// The window's Claude logins and the one it runs on.
typedef WindowLogins = ({String current, List<LoginRow> logins});

T? _read<T>(T Function() f) {
  try {
    return f();
  } on Object {
    return null;
  }
}

Map<String, Object?>? _map(Object? v) =>
    v is Map ? v.cast<String, Object?>() : null;

List<Object?> _list(Object? v) => v is List ? v : const [];

List<LoginRow> _logins(Object? raw) => [
  for (final m in _list(raw))
    if (_map(m) case final m?) ?_read(() => LoginRow.fromJson(m)),
];

/// Profile [id]'s accounts in a `/system/profiles` answer; null when it is not listed.
ProfileAccounts? profileAccounts(Object? json, String id) {
  for (final p in _list(_map(json)?['profiles'])) {
    final m = _map(p);
    if (m == null || m['id'] != id) continue;
    final codex = _map(m['codex']);
    return (
      claude: _logins(m['logins']),
      claudeInUse: {
        for (final x in _list(m['claudeInUse']))
          if (x is String) x,
      },
      codex: codex == null ? null : _read(() => CodexLogins.fromJson(codex)),
    );
  }
  return null;
}

/// The accounts of a `/system/profiles/omp` answer (null without omp).
List<OmpRow> ompRows(Object? json) {
  final m = _map(json);
  final names = {
    for (final p in _list(m?['providers']))
      if (_map(p) case {'id': final String id, 'name': final String name})
        id: name,
  };
  return [
    for (final a in _list(m?['accounts']))
      if (_map(a)
          case {
                'providerId': final String provider,
                'label': final String label,
              } &&
              final m)
        (
          label: label,
          provider: names[provider] ?? provider,
          detail: m['detail'] is String ? m['detail'] as String : null,
          active: m['active'] == true,
        ),
  ];
}

/// A `GET /agent-logins` answer; null when it is not one.
WindowLogins? windowLogins(Object? json) => switch (_map(json)) {
  {'current': final String current} && final m => (
    current: current,
    logins: _logins(m['logins']),
  ),
  _ => null,
};

/// [u]'s reading at [now] (epoch ms): a window whose reset has passed is empty (shared/src/logins.ts).
({num? h5, num? week}) readingAt(LoginUsage u, num now) {
  num? at(num? pct, num? reset) =>
      pct != null && reset != null && reset <= now ? 0 : pct;
  return (h5: at(u.h5, u.h5Reset), week: at(u.week, u.weekReset));
}

/// Whether [l] can take a turn at [now]: not signed out, no refusal still running, no window full.
bool hasRoom(LoginRow l, num now) {
  if (l.signedOut == true) return false;
  final u = l.usage;
  if (u == null) return true;
  if (u.blocked != null && u.blocked! > now) return false;
  final r = readingAt(u, now);
  return (r.h5 ?? 0) < 100 && (r.week ?? 0) < 100;
}

/// When a login with no room gets it back (epoch ms): its refusal's end, else its full window's reset; null when none
/// is known.
num? limitEnd(LoginUsage? u, num now) {
  if (u == null) return null;
  final r = readingAt(u, now);
  final ends = [
    if (u.blocked case final b? when b > now) b,
    if ((r.h5 ?? 0) >= 100) ?u.h5Reset,
    if ((r.week ?? 0) >= 100) ?u.weekReset,
  ];
  return ends.isEmpty ? null : ends.reduce((a, b) => a > b ? a : b);
}

enum AccountState { signedOut, limit, inUse }

/// An account's state, the first that holds: signed out, no room left, in use; null for none. [l] is null for an
/// account with no readings (omp's).
AccountState? accountState(LoginRow? l, bool inUse, num now) =>
    l?.signedOut == true
    ? AccountState.signedOut
    : l != null && !hasRoom(l, now)
    ? AccountState.limit
    : inUse
    ? AccountState.inUse
    : null;

/// Whether ChatGPT account [l] offers Use: not the current one, not signed out, and the profile's Codex can switch.
bool canUse(CodexLogins codex, LoginRow l) =>
    codex.canAdd && l.id != codex.current && l.signedOut != true;

/// A refused switch's reason in [lang], as the web words it (web/src/plugins/projects/api.ts): [busy] for a busy agent,
/// the keychain and a signed-out account by name, else the server's `error`, else that the log has the details.
String refusal(HttpAnswer r, String lang, WebKey busy) {
  final text = utf8.decode(r.body, allowMalformed: true).trim();
  final j = _map(_read(() => jsonDecode(text)));
  if (j == null) return text.isEmpty ? 'HTTP ${r.status}' : text;
  return switch (j['where']) {
    'busy' => webString(busy, lang),
    'codex-keyring' => webString(WebKey.codexKeyring, lang),
    'codex-signed-out' => webString(WebKey.codexSignedOut, lang),
    _ => switch (j['error']) {
      final String e when e.isNotEmpty => e,
      _ => webString(WebKey.serverLogDetail, lang),
    },
  };
}
