// Says whether what is on GitHub's main actually reached the server.
//
//   npm run deploy:status
//
// A push is not a deploy. CI deploys only when every check is green, and a red
// run changes nothing anybody would notice - the push succeeded, the site is
// up, and it is simply still the old version. This prints the last few runs
// with the step that failed, and exits non-zero unless the newest commit on
// main was deployed, so "is my fix live?" has an answer that is not a guess.
//
// Reads GitHub's public API with no token; plain Node, no dependencies.

import { execSync } from "node:child_process";

const REPO = process.env.DEPLOY_STATUS_REPO || "Arifur999/ss-manufacture-backend";
const API = `https://api.github.com/repos/${REPO}/actions`;

// Without a token GitHub allows 60 requests an hour from one address, which
// is plenty for asking now and then and not for asking in a loop. Set
// GITHUB_TOKEN to lift that.
const get = async (url) => {
    const headers = { Accept: "application/vnd.github+json" };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const res = await fetch(url, { headers });
    if (res.status === 403 || res.status === 429) {
        throw new Error(
            `GitHub is rate-limiting this address (60 requests an hour without a token). Wait a while, set GITHUB_TOKEN, or open https://github.com/${REPO}/actions`,
        );
    }
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${url}`);
    return res.json();
};

const short = (sha) => String(sha || "").slice(0, 7);

const localHead = () => {
    try {
        return execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    } catch {
        return "";
    }
};

const main = async () => {
    const { workflow_runs: runs = [] } = await get(`${API}/runs?branch=main&per_page=5`);
    if (runs.length === 0) {
        console.log("No CI runs found.");
        process.exit(1);
    }

    for (const run of runs) {
        const mark = run.status !== "completed" ? "…" : run.conclusion === "success" ? "✔" : "✘";
        console.log(`${mark} ${short(run.head_sha)}  ${run.status === "completed" ? run.conclusion : run.status}  ${run.display_title}`);
    }

    const latest = runs[0];
    const head = localHead();
    console.log("");

    if (head && head !== latest.head_sha) {
        console.log(`Your local commit ${short(head)} is not the newest run (${short(latest.head_sha)}) - not pushed yet, or CI has not started.`);
    }

    if (latest.status !== "completed") {
        console.log("The newest run is still going. Run this again in a few minutes.");
        process.exit(2);
    }

    if (latest.conclusion === "success") {
        console.log(`LIVE: ${short(latest.head_sha)} passed every check and was deployed.`);
        return;
    }

    const { jobs = [] } = await get(`${API}/runs/${latest.id}/jobs`);
    console.log(`NOT LIVE: ${short(latest.head_sha)} was not deployed. The server is still on an older version.`);
    for (const job of jobs) {
        for (const step of job.steps || []) {
            if (step.conclusion === "failure") console.log(`  failed: ${job.name} -> ${step.name}`);
        }
    }
    console.log(`  log: ${latest.html_url}`);
    process.exit(1);
};

main().catch((error) => {
    console.log(`Could not read the deploy status: ${error.message}`);
    process.exit(1);
});
