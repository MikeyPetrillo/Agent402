<?php
/**
 * Plugin Name:       Agent402 Tollbooth
 * Plugin URI:        https://agent402.tools/tollbooth
 * Description:       Open-source pay-per-crawl gate for WordPress. Ask AI crawlers for a proof-of-work per request while humans browse free, or take USDC with a payment verifier of your own. Mirrors the agent402-tollbooth npm package for non-Node sites.
 * Version:           0.1.4
 * Requires at least: 5.8
 * Requires PHP:      7.4
 * Author:            Havok Holdings LLC
 * Author URI:        https://github.com/MikeyPetrillo/Agent402
 * License:           MIT
 * License URI:       https://opensource.org/licenses/MIT
 * Text Domain:       agent402-tollbooth
 *
 * The classifier here is intentionally a faithful PHP port of
 * tollbooth/bots.js + tollbooth/index.js shouldCharge(): same default UA
 * list, same modes, same observe semantics, same stats vocabulary. That
 * way an agency running mixed WP + Node clients sees one consistent
 * dashboard.
 *
 * WHAT THIS PLUGIN DOES TODAY
 *   By itself: it tells AI crawlers from people, counts them (observe mode),
 *   answers a charged crawler 402, and issues and checks the proof-of-work in
 *   that 402, each solution good for one request.
 *   Not by itself: it takes no money. USDC (x402) needs a "Verifier URL": an
 *   HTTP service that YOU run, which checks and settles the payment and signs
 *   its answer with the shared "Verifier secret" (verify_with_worker; the
 *   contract is in the README). None ships with this plugin, and the
 *   Cloudflare Worker template is not one: it is a gate of its own. Until
 *   one is set, the 402 names no price. To be paid with nothing to build,
 *   run the npm package as a proxy in front of the site.
 */

if (!defined('ABSPATH')) { exit; }

class Agent402_Tollbooth {

    const OPT_KEY        = 'agent402_tollbooth_options';
    const STATS_KEY      = 'agent402_tollbooth_stats';
    const VERSION        = '0.1.4';
    const MIN_SECRET_LEN = 32;
    const VERIFY_DOMAIN  = 'agent402-tollbooth-verify.v1';
    const NONCE_ACTION   = 'agent402_tollbooth_save';
    const ADMIN_SLUG     = 'agent402-tollbooth';
    const POW_SECRET_KEY = 'agent402_tollbooth_pow_secret';
    const POW_USED_KEY   = 'agent402_tb_used_';
    const POW_BITS       = 18;
    const POW_TTL        = 300;
    const RETRY_SECONDS  = 30;

    /** Mirrors tollbooth/bots.js AI_BOTS exactly. Update both together. */
    const AI_BOTS = [
        'GPTBot', 'OAI-SearchBot', 'ChatGPT-User',
        'ClaudeBot', 'Claude-Web', 'anthropic-ai', 'Claude-User',
        'PerplexityBot', 'Perplexity-User',
        'CCBot', 'Bytespider', 'Google-Extended', 'Amazonbot',
        'cohere-ai', 'Meta-ExternalAgent', 'Meta-ExternalFetcher',
        'Applebot-Extended', 'Diffbot', 'Omgilibot', 'ImagesiftBot',
        'YouBot', 'Timpibot', 'DuckAssistBot', 'PetalBot',
        'FriendlyCrawler', 'AI2Bot', 'Scrapy', 'python-requests',
        'Claude-SearchBot', 'MistralAI-User', 'GoogleOther', 'Google-CloudVertexBot',
        'GoogleAgent-Mariner', 'cohere-training-data-crawler', 'FirecrawlAgent',
        'PhindBot', 'PanguBot', 'img2dataset', 'Webzio-Extended', 'YandexAdditional',
        'bedrockbot', 'iaskspider', 'Andibot', 'Kangaroo Bot', 'python-httpx',
        'meta-webindexer', 'ExaSearchBot',
    ];

    /**
     * Mirrors tollbooth/bots.js AI_USER_FETCHERS: an assistant fetching one
     * page a person asked it for. In the list above and left free by default,
     * as in every build (the training+search preset). To charge them as well:
     * add_filter('agent402_tollbooth_charge_user_fetchers', '__return_true');
     */
    const USER_FETCHERS = [
        'ChatGPT-User', 'Claude-User', 'Perplexity-User', 'Meta-ExternalFetcher', 'MistralAI-User',
        'GoogleAgent-Mariner',
    ];

    /**
     * Mirrors tollbooth/bots.js KNOWN_FREE_GROUPS: search engines, link
     * previews and monitors. Free in strict mode too. The name is the
     * client's own word; nothing here proves who sent it.
     */
    const KNOWN_FREE = [
        'Googlebot', 'Google-InspectionTool', 'Storebot-Google', 'AdsBot-Google', 'Mediapartners-Google',
        'APIs-Google', 'FeedFetcher-Google', 'Google-Site-Verification', 'bingbot', 'BingPreview',
        'msnbot', 'adidxbot', 'MicrosoftPreview', 'DuckDuckBot', 'Bravebot', 'YandexBot',
        'YandexImages', 'YandexMobileBot', 'Baiduspider', 'Applebot', 'Slurp',
        'Sogou', 'SeznamBot', 'Qwantbot', 'Qwantify', 'MojeekBot',
        'Yeti', 'NaverBot', 'ia_archiver', 'archive.org_bot', 'facebookexternalhit',
        'Facebot', 'Twitterbot', 'Slackbot', 'Slack-ImgProxy', 'LinkedInBot',
        'Discordbot', 'WhatsApp', 'TelegramBot', 'Pinterestbot', 'Pinterest/',
        'redditbot', 'SkypeUriPreview', 'vkShare', 'Embedly', 'Iframely',
        'Mastodon', 'Bluesky Cardyb', 'Snap URL Preview', 'Google-PageRenderer', 'UptimeRobot',
        'Pingdom', 'StatusCake', 'Site24x7', 'Better Uptime', 'BetterStack',
        'Datadog', 'NewRelicPinger', 'GoogleStackdriverMonitoring', 'Uptime-Kuma', 'updown.io',
        'Checkly', 'HetrixTools', 'Chrome-Lighthouse', 'GTmetrix', 'Nagios',
        'Zabbix', 'kube-probe', 'ELB-HealthChecker', 'GoogleHC', 'Cloudflare-Healthchecks',
        'Cloudflare-Traffic-Manager',
    ];

    /**
     * Mirrors tollbooth/bots.js DEFAULT_FREE_PATHS. Files a crawler reads to
     * learn the site's rules: every client reads them free with GET or HEAD,
     * in every mode. A 402 on robots.txt reads to most crawlers as "no rules".
     * A "*" stands for part of one path segment; an entry ending "/*" covers
     * a folder. Change the list with the agent402_tollbooth_free_paths filter
     * (return an empty array for none).
     */
    const FREE_PATHS = [
        '/robots.txt', '/*sitemap*.xml', '/*sitemap*.xml.gz', '/sitemap.txt',
        '/sitemap/*.xml', '/sitemap/*.xml.gz', '/sitemaps/*.xml', '/sitemaps/*.xml.gz', '/.well-known/*',
        '/favicon.ico', '/ads.txt', '/app-ads.txt', '/security.txt', '/llms.txt', '/llms-full.txt',
    ];

    const MODES = ['observe', 'bots', 'all', 'strict'];

    public static function defaults() {
        return [
            'mode'         => 'observe',     // observe | bots | all | strict
            'pow'          => '1',           // offer the proof-of-work; '0' blocks a charged crawler that cannot pay
            'pay_to'       => '',            // 0x... Base wallet
            'price'        => '$0.002',
            'network'      => 'base',
            'verifier_url' => '',            // your verifier service for PoW/x402
            'verifier_secret' => '',         // shared HMAC key; the verifier signs its answer with it
            'site_id'      => parse_url(home_url(), PHP_URL_HOST) ?: 'wordpress',
            'enabled'      => '1',
        ];
    }

    public static function init() {
        register_activation_hook(__FILE__, [__CLASS__, 'on_activate']);
        register_deactivation_hook(__FILE__, [__CLASS__, 'on_deactivate']);

        // Hook the gate as early as possible, before WP routes are dispatched
        // and (importantly) before any heavy plugin bootstraps. We can't go
        // earlier than 'init' without forfeiting access to wp_remote_post.
        add_action('init', [__CLASS__, 'gate'], 0);

        add_action('admin_menu',  [__CLASS__, 'admin_menu']);
        add_action('admin_init',  [__CLASS__, 'admin_init']);
        add_action('admin_post_agent402_tollbooth_reset', [__CLASS__, 'admin_reset_stats']);
        add_action('admin_notices', [__CLASS__, 'admin_notice_verifier_secret']);
        add_action('admin_notices', [__CLASS__, 'admin_notice_user_fetchers']);
    }

    public static function on_activate() {
        if (get_option(self::OPT_KEY) === false) {
            update_option(self::OPT_KEY, self::defaults(), false);
        }
        if (get_option(self::STATS_KEY) === false) {
            update_option(self::STATS_KEY, self::zero_stats(), false);
        }
    }

    public static function on_deactivate() { /* keep options for re-activation */ }

    private static function zero_stats() {
        return [
            'requests'      => 0,
            'freeAllowed'   => 0,
            'wouldCharge'   => 0,   // observe-mode only
            'charged'       => 0,   // sent 402
            'powSolved'     => 0,
            'x402Paid'      => 0,
            'lastReset'     => time(),
        ];
    }

    private static function opts() {
        $o = get_option(self::OPT_KEY, []);
        return is_array($o) ? array_merge(self::defaults(), $o) : self::defaults();
    }

    private static function bump($key, $n = 1) {
        $s = get_option(self::STATS_KEY, self::zero_stats());
        if (!isset($s[$key])) { $s[$key] = 0; }
        $s[$key] += $n;
        update_option(self::STATS_KEY, $s, false);
    }

    /** Mirrors tollbooth/bots.js looksLikeBrowser(): a browser User-Agent and
     *  one more sign a browser sends, for a page or for a file a page loads. */
    private static function looks_human($ua, $accept) {
        if (!preg_match('#mozilla/[45]\.0|^opera/\d|^(lynx|links|elinks|w3m)\b#i', $ua)) return false;
        if (stripos($accept, 'text/html') !== false) return true;
        if (preg_match('/^(cors|navigate|no-cors|same-origin|websocket)$/i', (string)($_SERVER['HTTP_SEC_FETCH_MODE'] ?? ''))) return true;
        if (preg_match('/^(cross-site|same-origin|same-site|none)$/i', (string)($_SERVER['HTTP_SEC_FETCH_SITE'] ?? ''))) return true;
        if (preg_match('#^\s*(text/css|image/)#i', $accept)) return true;
        $ref  = parse_url((string)($_SERVER['HTTP_REFERER'] ?? ''));
        $host = strtolower((string)($_SERVER['HTTP_HOST'] ?? ''));
        if (!is_array($ref) || empty($ref['host']) || $host === '') return false;
        return strtolower($ref['host'] . (isset($ref['port']) ? ':' . $ref['port'] : '')) === $host;
    }

    /** Mirrors tollbooth/bots.js makeBotMatcher(): case-insensitive substring. */
    private static function matches($ua, $list) {
        if (!$ua) return false;
        $needle = strtolower($ua);
        foreach ($list as $b) {
            if (strpos($needle, strtolower($b)) !== false) return true;
        }
        return false;
    }

    /** The agents this site charges by name. */
    private static function is_known_bot($ua) {
        $charge_user = (bool) apply_filters('agent402_tollbooth_charge_user_fetchers', false);
        return self::matches($ua, $charge_user ? self::AI_BOTS : array_diff(self::AI_BOTS, self::USER_FETCHERS));
    }

    private static function should_charge($mode, $ua, $accept) {
        if ($mode === 'all')    return true;
        // Mirrors the Node gate (bots.js makeStrictRule): a listed AI crawler
        // pays in strict mode whatever it looks like; search engines, link
        // previews, monitors and assistants fetching for a person are free.
        if ($mode === 'strict') {
            if (self::is_known_bot($ua)) return true;
            if (self::matches($ua, self::KNOWN_FREE) || self::matches($ua, self::AI_BOTS)) return false;
            return !self::looks_human($ua, $accept);
        }
        return self::is_known_bot($ua); // 'bots' (default) and observe
    }

    // ---- Proof-of-work, checked here ----
    //
    // The same token the npm package issues (pow.js): "<challenge>.<expiry
    // ms>.<bits>.<resource>.<signature>", signed with a secret kept in this
    // site's database, bound to the method and address, good for five
    // minutes and for one request.

    private static function pow_secret() {
        global $wpdb;
        $have = get_option(self::POW_SECRET_KEY);
        if (is_string($have) && strlen($have) >= 32) return $have;
        // Two first requests at once must agree on one secret: the database
        // keeps the first row written, and both read that row back.
        $wpdb->query($wpdb->prepare("INSERT IGNORE INTO {$wpdb->options} (option_name, option_value, autoload) VALUES (%s, %s, 'no')", self::POW_SECRET_KEY, bin2hex(random_bytes(32))));
        wp_cache_delete(self::POW_SECRET_KEY, 'options');
        wp_cache_delete('notoptions', 'options');
        $row = $wpdb->get_var($wpdb->prepare("SELECT option_value FROM {$wpdb->options} WHERE option_name = %s", self::POW_SECRET_KEY));
        return is_string($row) && strlen($row) >= 32 ? $row : '';
    }

    private static function pow_sign($payload, $secret) {
        return rtrim(strtr(base64_encode(hash_hmac('sha256', $payload, $secret, true)), '+/', '-_'), '=');
    }

    private static function pow_resource() {
        return strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET') . ' ' . self::canonical_resource();
    }

    /** A fresh challenge for this request, or null when no secret can be kept. */
    private static function pow_challenge() {
        $secret = self::pow_secret();
        if ($secret === '') return null;
        $chal    = bin2hex(random_bytes(16));
        $exp     = (int) floor(microtime(true) * 1000) + self::POW_TTL * 1000;
        $payload = $chal . '.' . $exp . '.' . self::POW_BITS . '.' . self::pow_resource();
        $token   = $payload . '.' . self::pow_sign($payload, $secret);
        return [
            'algorithm'  => 'sha256',
            'challenge'  => $chal,
            'difficulty' => self::POW_BITS,
            'expires'    => $exp,
            'token'      => $token,
            'rule'       => 'Find an integer nonce so sha256("' . $chal . ':" + nonce) has >= ' . self::POW_BITS . ' leading zero bits, then resend the request with header  X-Pow-Solution: ' . $token . ':<nonce>',
        ];
    }

    private static function leading_zero_bits($raw) {
        $bits = 0;
        for ($i = 0; $i < strlen($raw); $i++) {
            $b = ord($raw[$i]);
            if ($b === 0) { $bits += 8; continue; }
            while (($b & 0x80) === 0) { $bits++; $b = ($b << 1) & 0xff; }
            break;
        }
        return $bits;
    }

    /** '' when the solution is good (and now used), else the reason. */
    private static function pow_check($header) {
        $cut = strrpos($header, ':');
        if ($cut === false) return 'malformed solution';
        $token = substr($header, 0, $cut);
        $nonce = substr($header, $cut + 1);
        $dot   = strrpos($token, '.');
        if ($dot === false) return 'malformed token';
        $payload = substr($token, 0, $dot);
        $parts   = explode('.', $payload, 4);
        if (count($parts) !== 4) return 'malformed token';
        $secret = self::pow_secret();
        if ($secret === '') return 'replay store unavailable';
        if (!hash_equals(self::pow_sign($payload, $secret), substr($token, $dot + 1))) return 'bad signature';
        list($chal, $exp, $bits, $resource) = $parts;
        if ($resource !== self::pow_resource()) return 'wrong resource';
        if (microtime(true) * 1000 > (float) $exp) return 'expired';
        if ((int) $bits < self::POW_BITS) return 'difficulty below policy';
        if (self::leading_zero_bits(hash('sha256', $chal . ':' . $nonce, true)) < (int) $bits) return 'insufficient work';
        $claimed = self::pow_claim($token);
        if ($claimed === null) return 'replay store unavailable';
        return $claimed ? '' : 'already used';
    }

    /** Claim a solved token once. One INSERT IGNORE on the unique option
     *  name: the database lets exactly one of two simultaneous copies win.
     *  true, false (used before) or null (the database gave no answer). */
    private static function pow_claim($token) {
        global $wpdb;
        $now = time();
        if (random_int(1, 50) === 1) {
            $wpdb->query($wpdb->prepare("DELETE FROM {$wpdb->options} WHERE option_name LIKE %s AND CAST(option_value AS UNSIGNED) < %d LIMIT 1000", $wpdb->esc_like(self::POW_USED_KEY) . '%', $now));
        }
        $n = $wpdb->query($wpdb->prepare("INSERT IGNORE INTO {$wpdb->options} (option_name, option_value, autoload) VALUES (%s, %s, 'no')", self::POW_USED_KEY . hash('sha256', $token), (string) ($now + self::POW_TTL + 60)));
        if ($n === false) return null;
        return (int) $n === 1;
    }

    /**
     * Mirrors tollbooth/bots.js makeFreePathMatcher(): whether this request
     * reads one of the free paths. GET and HEAD only. The match is exact on
     * the raw request path, never a prefix of it. A request with a query is
     * not a free one: WordPress picks the page by it ("/robots.txt?p=1" is
     * post 1). Nor is a path with a "%" escape, a backslash, a ";", an "&", a
     * "." or ".." segment or an empty segment, or a request with a header
     * that names another method or address: nothing the web server or
     * WordPress could answer with another page passes.
     */
    private static function is_free_path() {
        $method = strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET');
        if ($method !== 'GET' && $method !== 'HEAD') return false;
        $raw = $_SERVER['REQUEST_URI'] ?? '';
        if (!is_string($raw) || $raw === '' || $raw[0] !== '/') return false;
        $split = explode('?', $raw, 2);
        $path  = $split[0];
        if (($split[1] ?? '') !== '') return false;
        if (strlen($path) > 2048 || strpbrk($path, "%\\;&#") !== false || !preg_match('/^[!-~]+$/D', $path)) return false;
        if (self::asks_for_another($raw)) return false;
        $segs = explode('/', $path);
        $last = count($segs) - 1;
        foreach ($segs as $i => $seg) {
            if ($i === 0) continue;
            if ($seg === '.' || $seg === '..' || ($seg === '' && $i < $last)) return false;
        }
        $list = apply_filters('agent402_tollbooth_free_paths', self::FREE_PATHS);
        if (!is_array($list)) return false;
        foreach ($list as $entry) {
            if (!is_string($entry) || $entry === '' || $entry[0] !== '/' || preg_match('#^/\*+$#', $entry)) continue;
            if (strpos($entry, '*') === false) {
                if ($entry === $path) return true;
                continue;
            }
            $under = substr($entry, -2) === '/*';
            $body  = $under ? substr($entry, 0, -2) : $entry;
            $parts = array_map(function ($part) { return preg_quote($part, '#'); }, explode('*', $body));
            $re    = '#^' . implode('[^/]*', $parts) . ($under ? '/.+' : '') . '$#D';
            if (preg_match($re, $path) && !preg_match('#\.(php\d?|phtml|phar|cgi|pl|aspx?|jspx?)(/|$)#Di', $path)) return true;
        }
        return false;
    }

    /** Mirrors tollbooth/bots.js asksForAnother(): a header that some servers
     *  follow in place of the request's own method or address. One that says
     *  the same as the request changes nothing. */
    private static function asks_for_another($raw) {
        foreach (['X_HTTP_METHOD_OVERRIDE', 'X_HTTP_METHOD', 'X_METHOD_OVERRIDE'] as $h) {
            $v = strtoupper(trim((string) ($_SERVER['HTTP_' . $h] ?? '')));
            if ($v !== '' && $v !== 'GET' && $v !== 'HEAD') return true;
        }
        foreach (['X_ORIGINAL_URL', 'X_REWRITE_URL', 'X_OVERRIDE_URL', 'X_ORIGINAL_URI', 'X_FORWARDED_URI'] as $h) {
            $v = trim((string) ($_SERVER['HTTP_' . $h] ?? ''));
            if ($v === '') continue;
            $v = (string) preg_replace('#^https?://[^/?\#]*#i', '', $v);
            if ($v === $raw) continue;
            // What a proxy that takes a folder off the address notes down:
            // the same file, under that folder.
            $folder = substr($v, 0, -strlen($raw));
            if (in_array($h, ['X_ORIGINAL_URI', 'X_FORWARDED_URI'], true) && $raw !== '' && substr($v, -strlen($raw)) === $raw
                && preg_match('#^(/[A-Za-z0-9_~-]+)+$#D', $folder) && strpos($raw, '?') === false) continue;
            return true;
        }
        return false;
    }

    /**
     * Skip the gate for WP-CLI, cron, the admin screens and the login page.
     * The decision reads what WordPress is actually serving (is_admin(), and
     * the script that is running for the login page), never a prefix of the
     * raw REQUEST_URI, which can carry encoded or dot segments that the web
     * server resolves to a different script.
     */
    private static function should_skip() {
        if (defined('WP_CLI') && WP_CLI) return true;
        if (defined('DOING_CRON') && DOING_CRON) return true;
        if (is_admin()) return true;
        if (self::is_login_request()) return true;
        return false;
    }

    /** True only when wp-login.php itself is the script serving this request. */
    private static function is_login_request() {
        $now = $GLOBALS['pagenow'] ?? '';
        if ($now === 'wp-login.php') return true;
        $script = $_SERVER['SCRIPT_FILENAME'] ?? '';
        return is_string($script) && $script !== '' && basename($script) === 'wp-login.php';
    }

    public static function gate() {
        $opts = self::opts();
        if (empty($opts['enabled'])) return;
        if (self::should_skip()) return;

        $ua     = $_SERVER['HTTP_USER_AGENT'] ?? '';
        $accept = $_SERVER['HTTP_ACCEPT'] ?? '';
        // A saved mode this version does not know charges nobody: it is read
        // as observe, so a damaged or hand-edited option never turns into a
        // gate that blocks.
        $mode   = in_array($opts['mode'], self::MODES, true) ? $opts['mode'] : 'observe';

        self::bump('requests');

        // robots.txt, sitemaps, /.well-known/ and the like: free for every
        // client in every mode.
        if (self::is_free_path()) {
            self::bump('freeAllowed');
            return;
        }

        if (!self::should_charge($mode === 'observe' ? 'bots' : $mode, $ua, $accept)) {
            self::bump('freeAllowed');
            return;
        }

        // Observe-only: classify, count, never 402. Run for 7-14 days before
        // flipping enforcement on, same recommendation as the Node version.
        if ($mode === 'observe') {
            self::bump('wouldCharge');
            header('X-Tollbooth-Observed: would-charge');
            return;
        }

        // Free rail: the proof-of-work this site issued. A solution it did not
        // issue goes to the verifier, when one is set (kind "pow").
        $pow_header = (string) ($_SERVER['HTTP_X_POW_SOLUTION'] ?? '');
        $pow_error  = '';
        if ($pow_header !== '') {
            $pow_error = !empty($opts['pow']) ? self::pow_check($pow_header) : 'not offered here';
            $not_ours  = in_array($pow_error, ['malformed solution', 'malformed token', 'bad signature', 'not offered here'], true);
            if ($not_ours && self::verifier_ready($opts)
                && self::verify_with_worker($opts['verifier_url'], $opts['verifier_secret'], 'pow', $pow_header) === 'ok') {
                $pow_error = '';
            }
            if ($pow_error === '') {
                self::bump('powSolved');
                header('X-Tollbooth-Paid: pow');
                return;
            }
            header('X-Pow-Error: ' . $pow_error);
        }

        // Paid rail (x402 USDC): checked and settled by the verifier.
        $pay_header = $_SERVER['HTTP_X_PAYMENT'] ?? ($_SERVER['HTTP_PAYMENT_SIGNATURE'] ?? '');
        if (!empty($opts['pay_to']) && $pay_header && self::verifier_ready($opts)) {
            $paid = self::verify_with_worker($opts['verifier_url'], $opts['verifier_secret'], 'x402', $pay_header, $opts['pay_to'], $opts['price'], $opts['network']);
            if ($paid === 'ok') {
                self::bump('x402Paid');
                header('X-Tollbooth-Paid: x402');
                return;
            }
            // The verifier settles as well as checks, so no answer from it is
            // not "not charged": the client is told so, and to send the same
            // payment again.
            if ($paid === 'unknown') {
                self::send_unknown();
                exit;
            }
        }

        self::bump('charged');
        self::send_402($opts);
        exit;
    }

    /** A verifier is used only with both a URL and a long enough shared secret. */
    private static function verifier_ready($opts) {
        return !empty($opts['verifier_url'])
            && is_string($opts['verifier_secret'] ?? null)
            && strlen($opts['verifier_secret']) >= self::MIN_SECRET_LEN;
    }

    /**
     * A Verifier URL with no usable secret: what the verifier decides fails
     * closed (every X-Payment request gets a 402). A site that set the
     * URL before the secret existed lands here on upgrade.
     */
    public static function verifier_secret_missing($opts) {
        return !empty($opts['verifier_url']) && !self::verifier_ready($opts);
    }

    /**
     * Shown on every admin page, to administrators only, while the Verifier
     * URL is set and the secret is missing, so the refusal is never silent.
     */
    public static function admin_notice_verifier_secret() {
        if (!current_user_can('manage_options')) return;
        $opts = self::opts();
        if (!self::verifier_secret_missing($opts)) return;
        $settings = admin_url('options-general.php?page=' . self::ADMIN_SLUG);
        printf(
            '<div class="notice notice-error"><p><strong>%1$s</strong> %2$s <a href="%3$s">%4$s</a></p></div>',
            esc_html__('Agent402 Tollbooth:', 'agent402-tollbooth'),
            esc_html(sprintf(
                /* translators: %d: minimum secret length */
                __('a Verifier URL is set but the Verifier secret is missing or shorter than %d characters. The verifier now needs this secret: every answer it gives must carry an HMAC made with it. Until it is set, crawlers that pay (x402) are refused with a 402. The proof-of-work this site issues itself is not affected.', 'agent402-tollbooth'),
                self::MIN_SECRET_LEN
            )),
            esc_url($settings),
            esc_html__('Set the Verifier secret', 'agent402-tollbooth')
        );
    }

    /**
     * Said on the Plugins screen and on this plugin's own page until the owner
     * has chosen (the filter below, either way): assistants read free by
     * default, and before 0.1.4 they were charged. Mode "all" charges everyone.
     */
    public static function admin_notice_user_fetchers() {
        if (!current_user_can('manage_options')) return;
        if (has_filter('agent402_tollbooth_charge_user_fetchers')) return;
        if ((self::opts()['mode'] ?? '') === 'all') return;
        $screen = function_exists('get_current_screen') ? get_current_screen() : null;
        if (!$screen || !in_array($screen->id, ['plugins', 'settings_page_' . self::ADMIN_SLUG], true)) return;
        printf(
            '<div class="notice notice-info"><p><strong>%1$s</strong> %2$s</p><p>%3$s <code>%4$s</code></p><p>%5$s <code>%6$s</code></p></div>',
            esc_html__('Agent402 Tollbooth:', 'agent402-tollbooth'),
            esc_html(sprintf(
                /* translators: %s: a list of assistant names */
                __('AI assistants opening a page because a person asked read free: %s. Before version 0.1.4 they were on the charge list.', 'agent402-tollbooth'),
                implode(', ', self::USER_FETCHERS)
            )),
            esc_html__('To charge them, add this to your theme or a small plugin:', 'agent402-tollbooth'),
            esc_html("add_filter('agent402_tollbooth_charge_user_fetchers', '__return_true');"),
            esc_html__('To keep them free and stop this notice:', 'agent402-tollbooth'),
            esc_html("add_filter('agent402_tollbooth_charge_user_fetchers', '__return_false');")
        );
    }

    /**
     * The string a verifier signs to pass one request. Binds the answer to
     * the rail, the exact resource, the credential presented and a fresh
     * per-call nonce, so a stored or generic answer passes nothing else.
     */
    public static function verify_message($kind, $resource, $nonce, $token) {
        return self::VERIFY_DOMAIN . "\n" . $kind . "\n" . $resource . "\n" . $nonce . "\n" . hash('sha256', (string)$token);
    }

    /**
     * Delegate verification to the configured verifier. We POST a JSON
     * envelope with a fresh nonce; the verifier must answer 200 with
     * {"ok": true, "nonce": <same>, "sig": hex HMAC-SHA256(secret,
     * verify_message(kind, resource, nonce, token))}. A bare {"ok": true}
     * is not a pass. Answers 'ok', 'refused' (a verdict that is not a pass)
     * or 'unknown' (no answer in 8 seconds, a dropped connection, a 5xx):
     * neither of the last two lets the request through.
     */
    private static function verify_with_worker($url, $secret, $kind, $token, $payTo = '', $price = '', $network = '') {
        $resource = self::canonical_resource();
        $nonce    = bin2hex(random_bytes(16));
        $body = json_encode([
            'kind'     => $kind,
            'token'    => $token,
            'resource' => $resource,
            'nonce'    => $nonce,
            'payTo'    => $payTo,
            'price'    => $price,
            'network'  => $network,
        ]);
        $resp = wp_remote_post($url, [
            'timeout'     => 8,
            'headers'     => ['Content-Type' => 'application/json'],
            'body'        => $body,
            'data_format' => 'body',
            'redirection' => 0,
        ]);
        if (is_wp_error($resp)) return 'unknown';
        $code = (int) wp_remote_retrieve_response_code($resp);
        if ($code >= 500) return 'unknown';
        if ($code !== 200) return 'refused';
        $j = json_decode(wp_remote_retrieve_body($resp), true);
        return self::verifier_answer_ok($j, $secret, $kind, $resource, $nonce, $token) ? 'ok' : 'refused';
    }

    /** Accept a verifier answer only when its HMAC matches this exact request. */
    public static function verifier_answer_ok($j, $secret, $kind, $resource, $nonce, $token) {
        if (!is_array($j) || ($j['ok'] ?? null) !== true) return false;
        if (!is_string($j['nonce'] ?? null) || !hash_equals($nonce, $j['nonce'])) return false;
        if (!is_string($j['sig'] ?? null)) return false;
        $expected = hash_hmac('sha256', self::verify_message($kind, $resource, $nonce, $token), $secret);
        return hash_equals($expected, strtolower($j['sig']));
    }

    private static function canonical_resource() {
        $scheme = (isset($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') ? 'https' : 'http';
        $host   = $_SERVER['HTTP_HOST'] ?? parse_url(home_url(), PHP_URL_HOST);
        $uri    = $_SERVER['REQUEST_URI'] ?? '/';
        return $scheme . '://' . $host . $uri;
    }

    /**
     * What the 402 says, from what this site can take (mirrors edge.js
     * describe402): a payment is named only when a wallet is set and a
     * verifier can check it, the proof-of-work only while it is on.
     */
    private static function message_402($opts) {
        $paid = self::verifier_ready($opts) && !empty($opts['pay_to']);
        $pow  = !empty($opts['pow']);
        if ($paid && $pow) {
            return 'This resource charges automated / AI clients per request. Humans browse free; bots pay in USDC via x402 or by solving a proof-of-work.';
        }
        if ($paid) {
            return 'This resource charges automated / AI clients per request. Humans browse free; bots pay in USDC per request. A payment is required: no proof-of-work is offered.';
        }
        if ($pow) {
            return 'This resource asks automated / AI clients for a proof-of-work per request. Humans browse free; solve the challenge in this response and resend.';
        }
        return 'This resource does not serve automated / AI clients: this gate offers no payment method and no proof-of-work. Humans browse free.';
    }

    private static function send_402($opts) {
        $resource = self::canonical_resource();
        $body = [
            'error'   => 'Payment Required',
            'message' => self::message_402($opts),
            'accepts' => (empty($opts['pay_to']) || !self::verifier_ready($opts)) ? [] : [[
                'scheme'             => 'exact',
                'network'            => $opts['network'] ?: 'base',
                'maxAmountRequired'  => $opts['price']   ?: '$0.001',
                'asset'              => 'USDC',
                'payTo'              => $opts['pay_to'],
                'resource'           => $resource,
            ]],
        ];
        $challenge = !empty($opts['pow']) ? self::pow_challenge() : null;
        if ($challenge) $body['proofOfWork'] = $challenge;
        self::no_store();
        status_header(402, 'Payment Required');
        header('Content-Type: application/json');
        echo wp_json_encode($body);
    }

    /** Never stored: a cached 402 would be handed to a person. The constant is
     *  the one WordPress page caches read. */
    private static function no_store() {
        if (!defined('DONOTCACHEPAGE')) define('DONOTCACHEPAGE', true);
        nocache_headers();
        header('Cache-Control: no-store');
    }

    /** No answer about a payment that may have been taken. */
    private static function send_unknown() {
        self::no_store();
        status_header(503, 'Service Unavailable');
        header('Retry-After: ' . self::RETRY_SECONDS);
        header('X-Tollbooth-Error: x402-outcome-unknown');
        header('Content-Type: application/json');
        echo wp_json_encode([
            'error'   => 'Payment outcome unknown',
            'message' => 'Your payment was sent to be checked and settled and no answer came back in time, so it may have been charged. Do not sign a new payment yet: send this same request, with the same payment, again in ' . self::RETRY_SECONDS . ' seconds.',
            'charged' => 'unknown',
            'retryAfterSeconds' => self::RETRY_SECONDS,
        ]);
    }

    public static function admin_menu() {
        add_options_page(
            'Agent402 Tollbooth',
            'Agent402 Tollbooth',
            'manage_options',
            self::ADMIN_SLUG,
            [__CLASS__, 'render_admin_page']
        );
    }

    public static function admin_init() {
        register_setting(self::ADMIN_SLUG, self::OPT_KEY, [
            'type'              => 'array',
            'sanitize_callback' => [__CLASS__, 'sanitize_opts'],
            'default'           => self::defaults(),
        ]);
    }

    public static function sanitize_opts($input) {
        $cur = self::opts();
        $out = $cur;

        $modes = ['observe', 'bots', 'all', 'strict'];
        $out['mode']         = in_array(($input['mode'] ?? ''), $modes, true) ? $input['mode'] : $cur['mode'];
        $out['pow']          = !empty($input['pow']) ? '1' : '0';
        // A wallet or a price the gate cannot use is not saved: the last good
        // one stays, and the page says why. The value is not echoed back.
        $wallet = trim((string)($input['pay_to'] ?? ''));
        if ($wallet === '' || preg_match('/^0x[0-9a-fA-F]{40}$/D', $wallet)) $out['pay_to'] = $wallet;
        else add_settings_error(self::OPT_KEY, 'pay_to', __('USDC wallet: that is not a wallet address, so it was not saved. Use the public receive address: 0x and 40 hex digits.', 'agent402-tollbooth'));
        $price = trim((string)($input['price'] ?? ''));
        if (preg_match('/^\$?(0|[1-9]\d*)(\.\d{1,6})?$/D', $price) && (float) ltrim($price, '$') > 0) $out['price'] = $price;
        else add_settings_error(self::OPT_KEY, 'price', __('Price: that is not a price, so it was not saved. Use dollars with at most 6 decimals, for example $0.002.', 'agent402-tollbooth'));
        $out['network']      = in_array(($input['network'] ?? ''), ['base', 'base-sepolia', 'polygon', 'arbitrum'], true) ? $input['network'] : 'base';
        $out['verifier_url'] = esc_url_raw($input['verifier_url'] ?? '');
        // A blank field keeps the saved secret (the form never echoes it back).
        $sec = isset($input['verifier_secret']) ? trim((string)$input['verifier_secret']) : '';
        $out['verifier_secret'] = $sec !== '' ? preg_replace('/[^\x21-\x7e]/', '', $sec) : ($cur['verifier_secret'] ?? '');
        $out['site_id']      = sanitize_text_field($input['site_id'] ?? $cur['site_id']);
        $out['enabled']      = !empty($input['enabled']) ? '1' : '0';
        return $out;
    }

    public static function admin_reset_stats() {
        if (!current_user_can('manage_options')) wp_die('forbidden');
        check_admin_referer('agent402_tollbooth_reset');
        update_option(self::STATS_KEY, self::zero_stats(), false);
        wp_safe_redirect(admin_url('options-general.php?page=' . self::ADMIN_SLUG . '&reset=1'));
        exit;
    }

    public static function render_admin_page() {
        if (!current_user_can('manage_options')) return;
        $opts  = self::opts();
        $stats = get_option(self::STATS_KEY, self::zero_stats());
        $since = human_time_diff($stats['lastReset'], time());
        $reset_url = wp_nonce_url(
            admin_url('admin-post.php?action=agent402_tollbooth_reset'),
            'agent402_tollbooth_reset'
        );
        ?>
        <div class="wrap">
          <h1>Agent402 Tollbooth</h1>
          <p>
            Pay-per-crawl for this site. Ask AI crawlers for a proof-of-work per request while humans browse free. USDC (x402) needs a payment verifier that you run.
            <a href="https://agent402.tools/tollbooth" target="_blank" rel="noopener">Docs</a>
          </p>

          <?php if (!empty($_GET['settings-updated'])): ?>
            <?php settings_errors(self::OPT_KEY); ?>
            <div class="notice notice-success is-dismissible"><p>Settings saved.</p></div>
          <?php endif; ?>
          <?php if (!empty($_GET['reset'])): ?>
            <div class="notice notice-success is-dismissible"><p>Stats reset.</p></div>
          <?php endif; ?>

          <h2>Stats <small style="color:#666;">(since <?php echo esc_html($since); ?> ago)</small></h2>
          <table class="widefat striped" style="max-width:680px;">
            <tbody>
              <tr><th>Requests seen</th><td><?php echo (int)$stats['requests']; ?></td></tr>
              <tr><th>Served free (people, search engines, previews, monitors)</th><td><?php echo (int)$stats['freeAllowed']; ?></td></tr>
              <tr><th>Would-charge (observe mode)</th><td><?php echo (int)$stats['wouldCharge']; ?></td></tr>
              <tr><th>Sent 402 (charged)</th><td><?php echo (int)$stats['charged']; ?></td></tr>
              <tr><th>Solved proof-of-work</th><td><?php echo (int)$stats['powSolved']; ?></td></tr>
              <tr><th>Paid in USDC (x402)</th><td><?php echo (int)$stats['x402Paid']; ?></td></tr>
            </tbody>
          </table>
          <p><a class="button" href="<?php echo esc_url($reset_url); ?>">Reset stats</a></p>

          <h2 style="margin-top:32px;">Settings</h2>
          <form method="post" action="options.php">
            <?php settings_fields(self::ADMIN_SLUG); ?>
            <table class="form-table" role="presentation">
              <tr>
                <th><label for="att-enabled">Enabled</label></th>
                <td>
                  <input type="checkbox" id="att-enabled" name="<?php echo esc_attr(self::OPT_KEY); ?>[enabled]" value="1" <?php checked($opts['enabled'], '1'); ?>>
                  <label for="att-enabled">Run the gate on every public request</label>
                </td>
              </tr>
              <tr>
                <th><label for="att-mode">Mode</label></th>
                <td>
                  <select id="att-mode" name="<?php echo esc_attr(self::OPT_KEY); ?>[mode]">
                    <option value="observe" <?php selected($opts['mode'],'observe'); ?>>observe: classify only, never 402 (recommended first)</option>
                    <option value="bots"    <?php selected($opts['mode'],'bots');    ?>>bots: charge known AI crawler UAs</option>
                    <option value="all"     <?php selected($opts['mode'],'all');     ?>>all: charge every visitor, people included</option>
                    <option value="strict"  <?php selected($opts['mode'],'strict');  ?>>strict: charge AI crawlers and anything that is not a browser, search engine, link preview or monitor</option>
                  </select>
                  <p class="description">Run <code>observe</code> for 7-14 days. Watch the stats fill in. Flip to <code>bots</code> when the numbers look right.</p>
                </td>
              </tr>
              <tr>
                <th><label for="att-pow">Proof-of-work</label></th>
                <td>
                  <input type="checkbox" id="att-pow" name="<?php echo esc_attr(self::OPT_KEY); ?>[pow]" value="1" <?php checked(!empty($opts['pow'])); ?>>
                  <label for="att-pow">Let a charged crawler pass by solving a small computation (this plugin issues and checks it)</label>
                  <p class="description">Off, a charged crawler is refused unless it can pay.</p>
                </td>
              </tr>
              <tr>
                <th><label for="att-pay-to">USDC wallet (Base)</label></th>
                <td>
                  <input type="text" id="att-pay-to" class="regular-text code" name="<?php echo esc_attr(self::OPT_KEY); ?>[pay_to]" value="<?php echo esc_attr($opts['pay_to']); ?>" placeholder="0x…">
                  <p class="description">Your own wallet. Settled funds go direct from the bot to this address; Agent402 never touches the money.</p>
                </td>
              </tr>
              <tr>
                <th><label for="att-price">Price per request</label></th>
                <td>
                  <input type="text" id="att-price" class="regular-text code" name="<?php echo esc_attr(self::OPT_KEY); ?>[price]" value="<?php echo esc_attr($opts['price']); ?>" placeholder="$0.002">
                </td>
              </tr>
              <tr>
                <th><label for="att-network">Network</label></th>
                <td>
                  <select id="att-network" name="<?php echo esc_attr(self::OPT_KEY); ?>[network]">
                    <option value="base"          <?php selected($opts['network'],'base');         ?>>base</option>
                    <option value="base-sepolia"  <?php selected($opts['network'],'base-sepolia'); ?>>base-sepolia (testnet)</option>
                    <option value="polygon"       <?php selected($opts['network'],'polygon');      ?>>polygon</option>
                    <option value="arbitrum"      <?php selected($opts['network'],'arbitrum');     ?>>arbitrum</option>
                  </select>
                </td>
              </tr>
              <tr>
                <th><label for="att-verifier">Verifier URL</label></th>
                <td>
                  <input type="url" id="att-verifier" class="regular-text code" name="<?php echo esc_attr(self::OPT_KEY); ?>[verifier_url]" value="<?php echo esc_attr($opts['verifier_url']); ?>" placeholder="https://verifier.your-domain.com/verify">
                  <p class="description">
                    Only to take USDC. An HTTP service that you run, which checks and settles x402 payments and signs each answer with the verifier secret below (contract in the plugin README). None ships with this plugin, and the Cloudflare Worker template is not one. Without it the 402 names no price and offers the proof-of-work.
                  </p>
                </td>
              </tr>
              <tr>
                <th><label for="att-verifier-secret">Verifier secret</label></th>
                <td>
                  <input type="password" autocomplete="new-password" id="att-verifier-secret" class="regular-text code" name="<?php echo esc_attr(self::OPT_KEY); ?>[verifier_secret]" value="" placeholder="<?php echo empty($opts['verifier_secret']) ? 'at least 32 characters' : '(saved; leave blank to keep)'; ?>">
                  <p class="description">Shared with your verifier. Every pass must carry an HMAC of this request made with it; the verifier URL is ignored until this is set (32 characters or more).</p>
                </td>
              </tr>
              <tr>
                <th><label for="att-site-id">Site ID</label></th>
                <td>
                  <input type="text" id="att-site-id" class="regular-text code" name="<?php echo esc_attr(self::OPT_KEY); ?>[site_id]" value="<?php echo esc_attr($opts['site_id']); ?>">
                  <p class="description">A label for this site, kept with these settings. Not sent anywhere yet. Defaults to your domain.</p>
                </td>
              </tr>
            </table>
            <?php submit_button(); ?>
          </form>

          <p style="margin-top:32px; color:#666;">
            Plugin version <?php echo esc_html(self::VERSION); ?> ·
            <a href="https://github.com/MikeyPetrillo/Agent402/tree/main/tollbooth/deploy/wordpress" target="_blank" rel="noopener">source</a> ·
            <a href="https://github.com/MikeyPetrillo/Agent402/issues" target="_blank" rel="noopener">report an issue</a>
          </p>
        </div>
        <?php
    }
}

Agent402_Tollbooth::init();
