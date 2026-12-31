// The window's data over its connection, as the web's `web/src/core/sdk/repository.ts`: one load path for the
// routes the screens read, `GET /tree?path=<dir>` (a list of `TreeEntry`), `/complete?q=` (`CompleteAnswer`: up to 30
// project-relative paths, folders ending in `/`), `/file?path=` (raw bytes, Range supported) and git's read-only views
// as the desktop's panel reads them (server/src/vcs.ts, shared/src/vcs.ts): `/git-status` (null outside a repository),
// `/vcs-diff`, `/vcs-file`, `/vcs-log`, `/vcs-commit` and `/vcs-commit-file`, the host's `/usage`, the window's
// `/sessions` and `/dictation`, a subagent's `/subagent` and a shell task's `/task-output`, their answers the generated protocol classes where there are any. Requests for the same route in flight share one answer, and none goes while the host is offline. Nothing
// is kept once answered (the web keeps the last answer for its watchers; the phone has none, its screens hold what
// they show).
import 'dart:convert';

import 'package:nb_channel/nb_channel.dart' show HttpAnswer;
import 'package:nb_protocol/nb_protocol.dart';

import '../chat/agent_connection.dart';

/// The largest file the phone opens.
const fileMaxBytes = 2000000;

/// Why a route did not answer: [status] is the HTTP status, null when the host could not be reached; [cause] what
/// broke, when the request or its answer failed rather than the host being offline.
class FilesError implements Exception {
  FilesError(this.status, [this.cause]);
  final int? status;
  final Object? cause;
  bool get outside => status == 403;
  bool get missing => status == 404;
  @override
  String toString() => 'FilesError($status)';
}

/// Folders first, then files, each by name without regard to case.
List<TreeEntry> sortEntries(Iterable<TreeEntry> entries) =>
    entries.toList()..sort((a, b) {
      if (a.dir != b.dir) return a.dir ? -1 : 1;
      final c = a.name.toLowerCase().compareTo(b.name.toLowerCase());
      return c != 0 ? c : a.name.compareTo(b.name);
    });

/// What reading a file gave.
sealed class FileRead {}

class FileText extends FileRead {
  FileText(this.text);
  final String text;
}

/// Not text (a NUL byte, or bytes that are not UTF-8), [size] in bytes.
class FileBinary extends FileRead {
  FileBinary(this.size);
  final int size;
}

class FileTooLarge extends FileRead {
  FileTooLarge(this.size);
  final int size;
}

/// The part of the bytes looked at for a NUL.
const _probe = 8000;

class Repository {
  Repository(this._conn);

  final AgentConnection _conn;
  final _inFlight = <String, Future<HttpAnswer>>{};

  /// Counts the writes begun and ended: a read never joins one asked for across a write.
  var _writes = 0;

  /// `GET` [route] of the window; [FilesError] (no status) when the host is offline or the stream broke. A request
  /// for the same route and headers on the same channel while one is on its way gets that one's answer.
  Future<HttpAnswer> get(String route, {Map<String, String>? headers}) {
    final http = _conn.http;
    if (http == null) return Future.error(FilesError(null));
    // by channel too: after a reconnect a request does not wait on one still out on the dead channel
    final key =
        '${identityHashCode(_conn.link.channel)} $_writes $route${headers == null ? '' : ' $headers'}';
    return _inFlight[key] ??= http('GET', route, headers: headers)
        .catchError((Object e) => throw FilesError(null, e))
        .whenComplete(() {
          _inFlight.remove(
            key,
          ); // a block: a returned future would be awaited, and this one is its own
        });
  }

  /// A write to the window ([method] is not `GET`); [FilesError] (no status) when the host is offline or the stream
  /// broke. A read asked for during or after it does not join one asked for before it.
  Future<HttpAnswer> write(
    String method,
    String route, {
    Map<String, String>? headers,
    List<int>? body,
  }) {
    final http = _conn.http;
    if (http == null) return Future.error(FilesError(null));
    _writes++;
    return http(method, route, headers: headers, body: body)
        .catchError((Object e) => throw FilesError(null, e))
        .whenComplete(() => _writes++);
  }

  /// The JSON answer of [route]; [FilesError] when it did not answer 200.
  Future<dynamic> _json(String route) async {
    final r = await get(route);
    if (r.status != 200) throw FilesError(r.status);
    try {
      return jsonDecode(utf8.decode(r.body));
    } on FormatException catch (e) {
      throw FilesError(null, e);
    }
  }

  /// The entries of project folder [dir] (relative; '' is the root).
  Future<List<TreeEntry>> tree(String dir) async {
    final j = await _json('/tree?path=${Uri.encodeQueryComponent(dir)}');
    return sortEntries([
      for (final e in j as List) TreeEntry.fromJson(e as Map<String, Object?>),
    ]);
  }

  /// The host's fuzzy search: paths relative to the project, a folder with a trailing `/`.
  Future<CompleteAnswer> complete(String q) async {
    final j = await _json('/complete?q=${Uri.encodeQueryComponent(q)}');
    return List<String>.from(j as List);
  }

  /// Reads [path] (relative to the project) for the code view. Asks for the first [fileMaxBytes] + 1 bytes with a
  /// Range request: a file over the cap is told by its total size and not downloaded.
  Future<FileRead> readText(String path) async {
    final r = await get(
      '/file?path=${Uri.encodeQueryComponent(path)}',
      headers: {'range': 'bytes=0-$fileMaxBytes'},
    );
    // a Range request for a 0-byte file is unsatisfiable (416, `bytes */0`): the file is empty
    if (r.status == 416 && (r.headers['content-range'] ?? '').endsWith('/0')) {
      return FileText('');
    }
    if (r.status != 200 && r.status != 206) throw FilesError(r.status);
    var size = r.body.length;
    final range = RegExp(
      r'/(\d+)$',
    ).firstMatch(r.headers['content-range'] ?? '');
    if (range != null) size = int.parse(range[1]!);
    if (size > fileMaxBytes || r.body.length > fileMaxBytes) {
      return FileTooLarge(size);
    }
    final head = r.body.length > _probe ? r.body.sublist(0, _probe) : r.body;
    if (head.contains(0)) return FileBinary(size);
    final text = utf8.decode(r.body, allowMalformed: true);
    // a few replacement characters are a stray byte; many are a binary file
    final bad = '\uFFFD'.allMatches(text).length;
    if (bad > 8 && bad * 100 > text.length) return FileBinary(size);
    return FileText(text);
  }

  /// The host's usage report, as the desktop's Usage tab reads it.
  Future<UsageReport> usage(
    UsageProvider provider,
    UsagePeriod period,
  ) async => UsageReport.fromJson(
    (await _json(
              '/usage?provider=${provider.toJson()}&period=${period.toJson()}',
            )
            as Map)
        .cast<String, Object?>(),
  );

  /// `GET /subagent`: the conversation of the subagent the Agent call [tool] of [session] started, as
  /// feed events, whether it still runs, and what the call named it. A 404 or 409 is a subagent not in this session.
  Future<
    ({List<ServerEvent> events, bool running, String type, String description})
  >
  subagent(String session, String tool) async {
    final j =
        await _json(
              '/subagent?${Uri(queryParameters: {'session': session, 'tool': tool}).query}',
            )
            as Map;
    return (
      events: [
        for (final e in j['events'] as List)
          ServerEvent.fromJson((e as Map).cast<String, Object?>()),
      ],
      running: j['running'] == true,
      type: j['type'] as String? ?? '',
      description: j['description'] as String? ?? '',
    );
  }

  /// `GET /task-output`: the end of shell task [task]'s output (at most 8 KiB, may hold escape
  /// sequences), its size, and whether it still runs. A 404 or 409 is a task the window no longer knows.
  Future<({String output, num totalBytes, bool truncated, bool running})>
  taskOutput(String session, String task) async {
    final j =
        await _json(
              '/task-output?${Uri(queryParameters: {'session': session, 'task': task}).query}',
            )
            as Map;
    return (
      output: j['output'] as String,
      totalBytes: j['totalBytes'] as num,
      truncated: j['truncated'] == true,
      running: j['running'] == true,
    );
  }

  /// The window's Whisper as Settings → Dictation shows it (`on`, `phase`, the sizes); null when it did not answer.
  Future<Map<Object?, Object?>?> dictation() async {
    try {
      final j = await _json('/dictation');
      return j is Map ? j : const {};
    } on FilesError {
      return null;
    }
  }

  /// Whether the window's project is in a git repository; null when the host did not say (offline, git timed out).
  Future<bool?> isGitRepo() async {
    try {
      return await _json('/git-status') != null;
    } on FilesError {
      return null;
    }
  }

  /// The sessions of the window's profile, of every folder, newest first.
  Future<SessionsView> sessions() async =>
      SessionsView.fromJson(await _json('/sessions') as Map<String, Object?>);

  /// Where changes are read from: this folder first, then the worktrees and the local branches.
  Future<List<Source>> sources() async => [
    for (final e in await _json('/sources') as List)
      Source.fromJson(e as Map<String, Object?>),
  ];

  /// The marks of [sources]: how far each is from its base, uncommitted work, an agent at work.
  Future<List<VcsBranch>> branches() async => [
    for (final e in await _json('/vcs-branches') as List)
      VcsBranch.fromJson(e as Map<String, Object?>),
  ];

  /// Moves the window's folder to the local branch [branch], or says why not.
  Future<GitSwitchAnswer> switchBranch(String branch) async {
    final r = await write(
      'POST',
      '/git-switch',
      headers: {'content-type': 'application/json'},
      body: utf8.encode(jsonEncode({'branch': branch})),
    );
    try {
      return GitSwitchAnswer.fromJson(
        jsonDecode(utf8.decode(r.body)) as Map<String, Object?>,
      );
    } on Object catch (e) {
      throw FilesError(r.status, e);
    }
  }

  /// The changes of source [src] (null: this folder) against [base]: a branch, `BASE` for the one it came from, null
  /// for what is not committed (a branch with no folder: `BASE`). Null outside a repository.
  Future<VcsRepoDiff?> changes({String? src, String? base}) async {
    final q = Uri(queryParameters: {'src': ?src, 'base': ?base}).query;
    final j = await _json(q.isEmpty ? '/vcs-diff' : '/vcs-diff?$q');
    return switch (VcsDiff.fromJson(j as Map<String, Object?>)) {
      final VcsRepoDiff d => d,
      _ => null,
    };
  }

  Future<VcsPatch> _patch(String route) async =>
      VcsPatch.fromJson(await _json(route) as Map<String, Object?>);

  /// One file of [changes] asked for the same way.
  Future<VcsPatch> changePatch(
    VcsFile f, {
    String? src,
    String? base,
  }) => _patch(
    '/vcs-file?${Uri(queryParameters: {'path': f.path, 'old': ?f.old, 'src': ?src, 'base': ?base}).query}',
  );

  /// The branch's commits (all branches' with [all]); empty outside a repository.
  Future<VcsLog> log({bool all = true}) async => VcsLog.fromJson(
    await _json('/vcs-log?all=${all ? 1 : 0}') as Map<String, Object?>,
  );

  Future<VcsCommitDetail> commit(String sha) async => VcsCommitDetail.fromJson(
    await _json('/vcs-commit?${Uri(queryParameters: {'sha': sha}).query}')
        as Map<String, Object?>,
  );

  Future<VcsPatch> commitPatch(String sha, VcsFile f) => _patch(
    '/vcs-commit-file?${Uri(queryParameters: {'sha': sha, 'path': f.path, if (f.old != null) 'old': f.old!}).query}',
  );
}
