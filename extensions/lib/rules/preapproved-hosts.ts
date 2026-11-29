/**
 * The documentation sites web_fetch counts as preapproved (pure), as Claude
 * Code does. Inside the web-fetch agent a page from any other site is framed
 * as coming "from a non-preapproved source", which the agent's prompt ties to
 * its quoting rules (tools/web-fetch/frame.ts, text.ts).
 *
 * The permission gate also fetches a page here without asking, once no deny,
 * ask or allow rule decided the call (matcher.ts `decide`); in auto mode it
 * skips the classifier only on a model with Claude Code's fast paths.
 *
 * An entry is a hostname, or a hostname and a path prefix. On GitHub's hosts
 * a path entry other than `github.com/anthropics` counts only for a
 * repository's root and its `main` branch, and a path that hides a `/`, `\`
 * or `.` behind percent-encoding never matches a path entry.
 */

export const PREAPPROVED_HOSTS: readonly string[] = [
	"platform.claude.com", "code.claude.com", "claude.dev", "www.claude.dev", "claude.com/docs",
	"modelcontextprotocol.io", "github.com/anthropics", "github.com/anthropic-experimental",
	"raw.githubusercontent.com/anthropics", "raw.githubusercontent.com/anthropic-experimental", "agentskills.io",
	"docs.python.org", "en.cppreference.com", "docs.oracle.com", "learn.microsoft.com", "developer.mozilla.org",
	"go.dev/doc", "go.dev/ref", "www.php.net", "docs.swift.org", "kotlinlang.org", "ruby-doc.org", "doc.rust-lang.org",
	"www.typescriptlang.org", "react.dev", "angular.io", "vuejs.org", "nextjs.org", "expressjs.com", "nodejs.org",
	"bun.sh", "jquery.com", "getbootstrap.com", "tailwindcss.com", "d3js.org", "threejs.org", "redux.js.org",
	"webpack.js.org", "jestjs.io", "reactrouter.com", "docs.djangoproject.com", "flask.palletsprojects.com",
	"fastapi.tiangolo.com", "pandas.pydata.org", "numpy.org", "www.tensorflow.org", "pytorch.org", "scikit-learn.org",
	"matplotlib.org", "requests.readthedocs.io", "jupyter.org", "laravel.com", "symfony.com",
	"wordpress.org/documentation", "docs.spring.io", "hibernate.org", "tomcat.apache.org", "gradle.org",
	"maven.apache.org", "asp.net", "dotnet.microsoft.com", "blazor.net", "reactnative.dev", "docs.flutter.dev",
	"developer.apple.com", "developer.android.com", "keras.io", "spark.apache.org", "huggingface.co/docs",
	"www.kaggle.com/docs", "www.mongodb.com", "redis.io", "www.postgresql.org", "dev.mysql.com", "www.sqlite.org",
	"graphql.org", "prisma.io", "docs.getdbt.com", "docs.aws.amazon.com", "cloud.google.com",
	"kubernetes.io", "www.docker.com", "www.terraform.io", "www.ansible.com", "vercel.com/docs", "docs.stripe.com",
	"docs.netlify.com", "devcenter.heroku.com", "dev.wix.com/docs", "cypress.io", "selenium.dev", "docs.unity.com",
	"docs.unrealengine.com", "git-scm.com", "nginx.org", "httpd.apache.org",
];

/** The entries that are a whole host, and the path prefixes of the others by host. */
const { WHOLE_HOSTS, PATH_PREFIXES } = (() => {
	const whole = new Set<string>();
	const prefixes = new Map<string, string[]>();
	for (const entry of PREAPPROVED_HOSTS) {
		const slash = entry.indexOf("/");
		if (slash === -1) {
			whole.add(entry);
			continue;
		}
		const host = entry.slice(0, slash);
		prefixes.set(host, [...(prefixes.get(host) ?? []), entry.slice(slash)]);
	}
	return { WHOLE_HOSTS: whole, PATH_PREFIXES: prefixes };
})();

/** GitHub's hosts, where a path entry covers only a repository's root and its main branch. */
const GITHUB_HOSTS = new Set(["github.com", "raw.githubusercontent.com"]);
/** The one GitHub path entry that covers every page under it. */
const WHOLE_GITHUB_ENTRY = "github.com/anthropics";

/** A repository's root or a page on its `main` branch. */
function onMainBranch(host: string, path: string): boolean {
	return host === "raw.githubusercontent.com"
		? /^\/[^/]+\/[^/]+\/refs\/heads\/main\/./.test(path)
		: /^\/[^/]+\/[^/]+(\/?|\/(tree|blob)\/main(\/.*)?)$/.test(path);
}

/** Whether a page at `hostname` and `pathname` (a URL's own fields) is on a preapproved site. */
export function isPreapprovedHost(hostname: string, pathname: string): boolean {
	if (WHOLE_HOSTS.has(hostname)) return true;
	const prefixes = PATH_PREFIXES.get(hostname);
	if (!prefixes) return false;
	// An encoded slash, backslash or dot could walk a prefix out of its folder.
	if (/%(25)*(2f|5c|2e)/i.test(pathname)) return false;
	for (const prefix of prefixes) {
		if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
			return !GITHUB_HOSTS.has(hostname) || hostname + prefix === WHOLE_GITHUB_ENTRY || onMainBranch(hostname, pathname);
		}
	}
	return false;
}

/** Whether `url` is a page on a preapproved site; false for a string that is not a URL. */
export function isPreapprovedUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return isPreapprovedHost(parsed.hostname, parsed.pathname);
	} catch {
		return false;
	}
}
