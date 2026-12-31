// The app's builds on GitHub: releases tagged `app-<build>`, each with one APK (.github/workflows/mobile.yml). The
// repository's other releases are the computer's.
import 'dart:convert';
import 'dart:io';

/// A build to install: its APK, how long it is and its sum.
typedef AppRelease = ({int build, Uri apk, int size, String sha256});

abstract class Releases {
  /// The newest build; null when there is none.
  Future<AppRelease?> newest();

  /// Writes [r]'s APK to [to], telling the bytes so far.
  Future<void> download(AppRelease r, File to, void Function(int got) onGot);
}

class GitHubReleases implements Releases {
  GitHubReleases([Uri? api])
    : _api =
          api ??
          Uri.parse(
            'https://api.github.com/repos/iCubeDm/nota-bene-ide/releases?per_page=50',
          );

  final Uri _api;

  /// A connection or a server that says nothing this long has failed.
  static const _quiet = Duration(seconds: 30);

  Future<T> _get<T>(
    Uri at,
    Future<T> Function(HttpClientResponse r) read,
  ) async {
    final client = HttpClient()..connectionTimeout = _quiet;
    try {
      final r = await (await client.getUrl(at)).close().timeout(_quiet);
      if (r.statusCode != 200) throw HttpException('${r.statusCode}', uri: at);
      return await read(r);
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<AppRelease?> newest() => _get(_api, (r) async {
    final list =
        jsonDecode(await r.timeout(_quiet).transform(utf8.decoder).join())
            as List;
    AppRelease? best;
    for (final x in list) {
      final found = _release(x as Map);
      if (found != null && found.build > (best?.build ?? 0)) best = found;
    }
    return best;
  });

  static AppRelease? _release(Map<Object?, Object?> x) {
    final build = RegExp(r'^app-(\d+)$').firstMatch('${x['tag_name']}');
    if (build == null || x['draft'] == true) return null;
    for (final a in x['assets'] as List) {
      if (a case {
        'name': final String name,
        'browser_download_url': final String url,
        'size': final int size,
        'digest': final String digest,
      } when name.endsWith('.apk') && digest.startsWith('sha256:')) {
        return (
          build: int.parse(build[1]!),
          apk: Uri.parse(url),
          size: size,
          sha256: digest.substring('sha256:'.length),
        );
      }
    }
    return null;
  }

  @override
  Future<void> download(AppRelease r, File to, void Function(int got) onGot) =>
      _get(r.apk, (answer) async {
        final out = to.openWrite();
        var got = 0;
        try {
          await out.addStream(
            answer.timeout(_quiet).map((chunk) {
              onGot(got += chunk.length);
              return chunk;
            }),
          );
        } finally {
          await out.close();
        }
      });
}
