// Your Hands-on config. `make install` copies this file to config.js (git-ignored) if that
// is missing; edit config.js, then reload the extension in chrome://extensions.
//
// URL patterns are full URLs where * matches anything (including / and ?).
// The scheme and host must be spelled out: no * before the first / after the host.

// The pages an agent may open in its agent tab.
export const NAVIGATION_ALLOWLIST = [
  'https://your-site.atlassian.net/browse/PROJ-*',
  'https://your-site.atlassian.net/jira/software/c/projects/PROJ/*',
];

// The pages where an agent may fill the visible form fields, in your shared tab or its agent tab.
// It only sets values you can watch appear: no clicks, no Enter, no submit. You open the form
// (e.g. Jira's Create dialog, or a field you click into) and you decide what gets saved.
// Where the page saves as you type (Jira's inline fields), a fill saves too.
export const FILL_ALLOWLIST = [
  'https://your-site.atlassian.net/browse/PROJ-*',
  'https://your-site.atlassian.net/jira/software/c/projects/PROJ/*',
];
