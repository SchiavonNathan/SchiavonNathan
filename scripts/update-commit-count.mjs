import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GITHUB_USERNAME = process.env.GITHUB_USERNAME || "SchiavonNathan";
const SPARKLINE_WEEKS = 20;

if (!GITHUB_TOKEN) {
  console.error("Missing GITHUB_TOKEN environment variable.");
  process.exit(1);
}

const SVG_TARGETS = [
  {
    path: resolve(REPO_ROOT, "assets/header-dark.svg"),
    accent: "#38bdf8",
    dotFill: "#7dd3fc",
    numberFill: "#e6edf3",
    mutedFill: "#8b949e",
    sepFill: "#484f58",
    sparkFillId: "gyr-dark-spark-fill",
  },
  {
    path: resolve(REPO_ROOT, "assets/header-light.svg"),
    accent: "#2563eb",
    dotFill: "#1d4ed8",
    numberFill: "#1f2328",
    mutedFill: "#57606a",
    sepFill: "#8c959f",
    sparkFillId: "gyr-light-spark-fill",
  },
];
const README_FILE = resolve(REPO_ROOT, "README.md");

async function graphql(query, variables = {}) {
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "SchiavonNathan-profile-header-updater",
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitHub GraphQL HTTP ${response.status}: ${body}`);
  }

  const payload = await response.json();
  if (payload.errors?.length) {
    throw new Error(`GitHub GraphQL errors: ${JSON.stringify(payload.errors)}`);
  }

  return payload.data;
}

async function fetchTelemetry(login) {
  const meta = await graphql(
    `
      query ($login: String!) {
        user(login: $login) {
          createdAt
          contributionsCollection {
            contributionYears
          }
        }
      }
    `,
    { login },
  );

  if (!meta?.user) {
    throw new Error(`GitHub user "${login}" not found.`);
  }

  const now = new Date();
  const toNow = now.toISOString();
  const from30 = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const fromWeeks = new Date(
    now.getTime() - (SPARKLINE_WEEKS + 2) * 7 * 24 * 60 * 60 * 1000,
  ).toISOString();

  const sinceYear = new Date(meta.user.createdAt).getUTCFullYear();
  const currentYear = now.getUTCFullYear();
  const yearSet = new Set(meta.user.contributionsCollection.contributionYears || []);
  for (let y = sinceYear; y <= currentYear; y += 1) {
    yearSet.add(y);
  }
  const years = [...yearSet].sort((a, b) => a - b);

  const yearFields = years
    .map(
      (y) => `
        y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") {
          totalCommitContributions
          restrictedContributionsCount
        }
      `,
    )
    .join("\n");

  const data = await graphql(
    `
      query ($login: String!, $from30: DateTime!, $fromWeeks: DateTime!, $toNow: DateTime!) {
        user(login: $login) {
          ${yearFields}
          last30: contributionsCollection(from: $from30, to: $toNow) {
            totalCommitContributions
            restrictedContributionsCount
          }
          recentCal: contributionsCollection(from: $fromWeeks, to: $toNow) {
            contributionCalendar {
              weeks {
                contributionDays {
                  contributionCount
                }
              }
            }
          }
        }
      }
    `,
    { login, from30, fromWeeks, toNow },
  );

  let publicCommits = 0;
  let restrictedCommits = 0;

  for (const y of years) {
    const col = data.user[`y${y}`];
    if (!col) continue;
    publicCommits += col.totalCommitContributions || 0;
    restrictedCommits += col.restrictedContributionsCount || 0;
  }

  const totalCommits = publicCommits + restrictedCommits;
  if (totalCommits <= 0) {
    throw new Error(`Computed commit count is ${totalCommits}; refusing to update SVGs.`);
  }

  const last30Commits =
    (data.user.last30?.totalCommitContributions || 0) +
    (data.user.last30?.restrictedContributionsCount || 0);

  const rawWeeks = data.user.recentCal?.contributionCalendar?.weeks || [];
  const weeklyCounts = rawWeeks.slice(-SPARKLINE_WEEKS).map((week) =>
    (week.contributionDays || []).reduce((sum, day) => sum + (day.contributionCount || 0), 0),
  );
  while (weeklyCounts.length < SPARKLINE_WEEKS) {
    weeklyCounts.unshift(0);
  }

  return {
    sinceYear,
    publicCommits,
    restrictedCommits,
    totalCommits,
    last30Commits,
    weeklyCounts,
  };
}

function buildSparklineGeometry(weeklyCounts, startX) {
  const stepX = 6;
  const yBottom = 138.5;
  const height = 15;
  const maxVal = Math.max(...weeklyCounts, 1);

  const points = weeklyCounts.map((count, idx) => {
    const x = startX + idx * stepX;
    const y = yBottom - (count / maxVal) * height;
    return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)) };
  });

  const linePath = points
    .map((pt, idx) => `${idx === 0 ? "M" : "L"}${pt.x},${pt.y}`)
    .join(" ");

  const first = points[0];
  const last = points[points.length - 1];
  const areaPath = `${linePath} L${last.x},${yBottom} L${first.x},${yBottom} Z`;

  return {
    startX: first.x,
    endX: last.x,
    yBottom,
    linePath,
    areaPath,
    last,
  };
}

function renderTelemetryGroup(theme, telemetry) {
  const formattedTotal = telemetry.totalCommits.toLocaleString("en-US");
  const formatted30d = telemetry.last30Commits.toLocaleString("en-US");
  const sinceStr = String(telemetry.sinceYear);

  const plainText = `${formattedTotal} commits since ${sinceStr} · ${formatted30d} in 30d`;
  const sparkStartX = Math.round(22 + plainText.length * 7.7 + 14);
  const spark = buildSparklineGeometry(telemetry.weeklyCounts, sparkStartX);

  return [
    `  <!-- TELEMETRY-START -->`,
    `  <g id="commits-stat" aria-label="${formattedTotal} commits since ${sinceStr}, ${formatted30d} in the last 30 days">`,
    `    <g stroke="${theme.accent}" stroke-width="1.4" stroke-linecap="round" fill="none" opacity="0.85">`,
    `      <line x1="2" y1="133.5" x2="5.5" y2="133.5" />`,
    `      <circle cx="8.5" cy="133.5" r="2.7" />`,
    `      <line x1="11.5" y1="133.5" x2="15" y2="133.5" />`,
    `    </g>`,
    `    <text x="22" y="138" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="12.5" letter-spacing="0.2"><tspan id="commit-count" fill="${theme.numberFill}" font-weight="600">${formattedTotal}</tspan><tspan fill="${theme.mutedFill}"> commits since </tspan><tspan id="commit-since" fill="${theme.mutedFill}">${sinceStr}</tspan><tspan fill="${theme.sepFill}"> · </tspan><tspan id="commit-30d" fill="${theme.accent}" font-weight="600">${formatted30d}</tspan><tspan fill="${theme.mutedFill}"> in 30d</tspan></text>`,
    `    <g id="activity-sparkline" aria-label="Weekly activity over the last ${SPARKLINE_WEEKS} weeks">`,
    `      <line x1="${spark.startX}" y1="${spark.yBottom}" x2="${spark.endX}" y2="${spark.yBottom}" stroke="${theme.accent}" stroke-opacity="0.16" stroke-width="0.75" />`,
    `      <path d="${spark.areaPath}" fill="url(#${theme.sparkFillId})" />`,
    `      <path d="${spark.linePath}" fill="none" stroke="${theme.accent}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" opacity="0.92" />`,
    `      <circle cx="${spark.last.x}" cy="${spark.last.y}" r="4" fill="${theme.accent}" opacity="0.22" />`,
    `      <circle cx="${spark.last.x}" cy="${spark.last.y}" r="1.9" fill="${theme.dotFill}" />`,
    `    </g>`,
    `  </g>`,
    `  <!-- TELEMETRY-END -->`,
  ].join("\n");
}

function replaceTelemetryBlock(svg, replacement) {
  const pattern = /  <!-- TELEMETRY-START -->[\s\S]*?  <!-- TELEMETRY-END -->/;
  if (!pattern.test(svg)) {
    throw new Error("Could not find TELEMETRY-START/END markers in SVG.");
  }
  const eol = svg.includes("\r\n") ? "\r\n" : "\n";
  return svg.replace(pattern, replacement.replace(/\n/g, eol));
}

async function main() {
  const telemetry = await fetchTelemetry(GITHUB_USERNAME);

  const hash = createHash("sha256")
    .update(
      JSON.stringify({
        totalCommits: telemetry.totalCommits,
        last30Commits: telemetry.last30Commits,
        weeklyCounts: telemetry.weeklyCounts,
        sinceYear: telemetry.sinceYear,
      }),
    )
    .digest("hex")
    .slice(0, 6);
  const versionTag = `${telemetry.totalCommits}-${hash}`;

  let changedFiles = 0;
  for (const theme of SVG_TARGETS) {
    const original = await readFile(theme.path, "utf8");
    const block = renderTelemetryGroup(theme, telemetry);
    const updated = replaceTelemetryBlock(original, block);

    if (updated !== original) {
      await writeFile(theme.path, updated, "utf8");
      changedFiles += 1;
    }
  }

  const readmeOriginal = await readFile(README_FILE, "utf8");
  const readmeUpdated = readmeOriginal.replace(
    /(\.\/assets\/header-(?:dark|light)\.svg)(?:\?v=[a-zA-Z0-9-]+)?/g,
    `$1?v=${versionTag}`,
  );
  if (readmeUpdated !== readmeOriginal) {
    await writeFile(README_FILE, readmeUpdated, "utf8");
    changedFiles += 1;
  }

  console.log(
    `Commits since ${telemetry.sinceYear}: ${telemetry.totalCommits.toLocaleString("en-US")} (public=${telemetry.publicCommits}, restricted=${telemetry.restrictedCommits}) | last 30d: ${telemetry.last30Commits} | weeks(${SPARKLINE_WEEKS}): [${telemetry.weeklyCounts.join(",")}] | Updated ${changedFiles} file(s).`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
