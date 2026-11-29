using System.Text.Json;

namespace WatchParty.Host;

/// <summary>
/// R35 / ADR-031: peer-to-peer plumbing is off unless the person allowed this
/// site. The guard itself is one script the host injects into every frame of the
/// site view (ADR-034 names that route), and the allow list is a small text file
/// in the folder the app copy sits in (ADR-043) - one site per line, keyed by the
/// site's host and port, so <c>127.0.0.1:8123</c> and <c>127.0.0.1:8124</c> are two
/// sites. Not the window's profile folder: that one is per debugging port (T184)
/// and two windows of the same copy must share the same answer.
///
/// An unreadable or unwritable file never takes the window down: the block stays
/// on and the failure is one log line, which is ADR-031's safer half.
/// </summary>
internal sealed class PeerBlock
{
    public const string RelativePath = "peer-allow.txt";

    /// <summary>A URL's host and port are short; anything longer is not one.</summary>
    private const int MaxSiteLength = 260;

    private readonly string _path;
    private readonly HashSet<string> _sites = new(StringComparer.OrdinalIgnoreCase);

    private PeerBlock(string path)
    {
        _path = path;
    }

    public int Count => _sites.Count;

    public bool IsAllowed(string site)
    {
        string? cleaned = Clean(site);
        return cleaned is not null && _sites.Contains(cleaned);
    }

    /// <summary>
    /// Reads the list from the app folder. A missing file is simply no site
    /// allowed yet; an unreadable one is a log line and an empty list, which
    /// leaves every page blocked.
    /// </summary>
    public static PeerBlock Load(string appFolder)
    {
        PeerBlock block = new(Path.Combine(appFolder, RelativePath));
        try
        {
            if (File.Exists(block._path))
            {
                foreach (string line in File.ReadLines(block._path))
                {
                    string site = line.Trim();
                    if (site.Length == 0 || site[0] == '#') continue;
                    if (Clean(site) is { } cleaned) block._sites.Add(cleaned);
                }
            }

            HostLog.Write($"peer: block on; {block._sites.Count} site(s) allowed in {RelativePath}");
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            block._sites.Clear();
            HostLog.Write($"peer: allow list unreadable at {block._path}: {HostLog.Ascii(error.Message)}; "
                + "every site stays blocked");
        }

        return block;
    }

    /// <summary>
    /// Remembers one site for this app folder. The file is written first and the
    /// list is grown only when that worked, so a copy that cannot write the file
    /// keeps blocking instead of forgetting the answer at the next launch.
    /// <c>false</c> is the answer T232b's switch is told about: the host posts
    /// <c>{kind:"peerAllowed",site,ok:false}</c> rather than leaving the page to
    /// claim a site it could not remember.
    /// </summary>
    public bool TryAllow(string site)
    {
        string? cleaned = Clean(site);
        if (cleaned is null)
        {
            HostLog.Write($"peer: allow refused for \"{HostLog.Ascii(site)}\"; it is not a host and port");
            return false;
        }

        if (_sites.Contains(cleaned)) return true;

        HashSet<string> next = new(_sites, StringComparer.OrdinalIgnoreCase) { cleaned };
        if (!Write(next)) return false;

        _sites.Add(cleaned);
        HostLog.Write($"peer: allowed {cleaned} for this app folder; remembered in {RelativePath}");
        return true;
    }

    /// <summary>
    /// The one script ADR-031's guard is. It runs in every frame of the site view
    /// before any page script (ADR-034's injection route), so it is everywhere a
    /// page could construct a peer connection. The allowed sites travel in the
    /// script's text: the host registers it again when the list grows, and the
    /// reloaded document then sees the new answer.
    ///
    /// The report is a message to the host, never a dialog, and the construction
    /// throws so a page cannot quietly fall through to a working connection.
    /// </summary>
    public string GuardScript()
    {
        string allowed = JsonSerializer.Serialize(
            _sites.OrderBy(site => site, StringComparer.Ordinal).ToArray());
        return $$"""
            (() => {
              try {
                const allowed = {{allowed}};
                const here = String(location.host || '').toLowerCase();
                if (allowed.some((site) => String(site).toLowerCase() === here)) return;
                const Native = window.RTCPeerConnection || window.webkitRTCPeerConnection;
                if (!Native) return;
                const refused = function RTCPeerConnection() {
                  try {
                    window.chrome.webview.postMessage({ kind: 'peerBlocked', site: here, href: String(location.href) });
                  } catch (error) {}
                  throw new Error('Watch Party blocked this page from connecting directly to other computers.');
                };
                refused.prototype = Native.prototype;
                window.RTCPeerConnection = refused;
                window.webkitRTCPeerConnection = refused;
              } catch (error) {}
            })();
            """;
    }

    /// <summary>
    /// A site as the file and the script hold it: trimmed, lower case, and only
    /// the characters a URL's host and port can have. Null is "this is not a
    /// site", which the caller reports rather than guesses around.
    /// </summary>
    private static string? Clean(string? site)
    {
        site = site?.Trim();
        if (string.IsNullOrEmpty(site) || site.Length > MaxSiteLength) return null;

        foreach (char character in site)
        {
            bool ok = character is >= 'a' and <= 'z'
                or >= 'A' and <= 'Z'
                or >= '0' and <= '9'
                or '.' or '-' or ':' or '[' or ']' or '_' or '~' or '%' or '+';
            if (!ok) return null;
        }

        return site.ToLowerInvariant();
    }

    private bool Write(HashSet<string> sites)
    {
        try
        {
            string? folder = Path.GetDirectoryName(_path);
            if (folder is not null) Directory.CreateDirectory(folder);
            File.WriteAllLines(_path, sites.OrderBy(site => site, StringComparer.Ordinal));
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            HostLog.Write($"peer: allow list could not be written at {_path}: {HostLog.Ascii(error.Message)}; "
                + "every site stays blocked");
            return false;
        }
    }
}
