import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GITHUB_USERNAME = process.env.GITHUB_USERNAME || "SchiavonNathan";

if (!GITHUB_TOKEN) {
  console.error("Missing GITHUB_TOKEN environment variable.");
  process.exit(1);
}

const SVG_FILES = [
  resolve(REPO_ROOT, "assets/header-dark.svg"),
  resolve(REPO_ROOT, "assets/header-light.svg"),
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

async function fetchLifetimeCommits(login) {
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

  const sinceYear = new Date(meta.user.createdAt).getUTCFullYear();
  const currentYear = new Date().getUTCFullYear();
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

  const yearlyData = await graphql(
    `
      query ($login: String!) {
        user(login: $login) {
          ${yearFields}
        }
      }
    `,
    { login },
  );

  let publicCommits = 0;
  let restrictedCommits = 0;

  for (const y of years) {
    const col = yearlyData.user[`y${y}`];
    if (!col) continue;
    publicCommits += col.totalCommitContributions || 0;
    restrictedCommits += col.restrictedContributionsCount || 0;
  }

  const totalCommits = publicCommits + restrictedCommits;
  if (totalCommits <= 0) {
    throw new Error(`Computed commit count is ${totalCommits}; refusing to update SVGs.`);
  }

  return { sinceYear, publicCommits, restrictedCommits, totalCommits };
}

function replaceTspanValue(svg, id, newValue) {
  const pattern = new RegExp(`(<tspan\\s+id="${id}"[^>]*>)[^<]*(</tspan>)`);
  if (!pattern.test(svg)) {
    throw new Error(`Could not find <tspan id="${id}"> in SVG.`);
  }
  return svg.replace(pattern, `$1${newValue}$2`);
}

async function main() {
  const { sinceYear, publicCommits, restrictedCommits, totalCommits } =
    await fetchLifetimeCommits(GITHUB_USERNAME);

  const formattedCount = totalCommits.toLocaleString("en-US");
  const sinceStr = String(sinceYear);

  let changedFiles = 0;
  for (const filePath of SVG_FILES) {
    const original = await readFile(filePath, "utf8");
    let updated = replaceTspanValue(original, "commit-count", formattedCount);
    updated = replaceTspanValue(updated, "commit-since", sinceStr);

    if (updated !== original) {
      await writeFile(filePath, updated, "utf8");
      changedFiles += 1;
    }
  }

  const readmeOriginal = await readFile(README_FILE, "utf8");
  const readmeUpdated = readmeOriginal.replace(
    /(\.\/assets\/header-(?:dark|light)\.svg)(?:\?v=\d+)?/g,
    `$1?v=${totalCommits}`,
  );
  if (readmeUpdated !== readmeOriginal) {
    await writeFile(README_FILE, readmeUpdated, "utf8");
    changedFiles += 1;
  }

  console.log(
    `Commits since ${sinceStr}: ${formattedCount} (public=${publicCommits}, restricted=${restrictedCommits}). Updated ${changedFiles} file(s).`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
