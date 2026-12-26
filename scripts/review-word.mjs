// CLI companion for reviewing and approving words via the protected API.
//
// Usage:
//   REVIEW_SECRET="your-secret" BASE_URL="http://127.0.0.1:8787" node scripts/review-word.mjs list
//   REVIEW_SECRET="your-secret" BASE_URL="http://127.0.0.1:8787" node scripts/review-word.mjs approve w01-azarm
//   REVIEW_SECRET="your-secret" BASE_URL="http://127.0.0.1:8787" node scripts/review-word.mjs draft w01-azarm

const secret = process.env.REVIEW_SECRET?.trim();
const baseUrl = (process.env.BASE_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const [cmd, arg] = process.argv.slice(2);

if (!secret) {
  console.error('Set REVIEW_SECRET in your environment before running this script.');
  process.exit(1);
}

const headers = {
  Authorization: `Bearer ${secret}`,
  'Content-Type': 'application/json',
};

if (cmd === 'list') {
  const res = await fetch(`${baseUrl}/api/review/words`, { headers });
  const data = await res.json();
  if (!res.ok) {
    console.error(data.error || `HTTP ${res.status}`);
    process.exit(1);
  }
  console.log(`Total: ${data.counts.total} | Draft: ${data.counts.draft} | Approved: ${data.counts.approved}`);
  for (const w of data.words) {
    const verseTag = w.verse ? `verse:${w.verse.poet}` : 'verse:null';
    console.log(`[${w.status.padEnd(8)}] L${w.level} ${w.id.padEnd(18)} ${w.word} (${verseTag})`);
  }
} else if ((cmd === 'approve' || cmd === 'draft') && arg) {
  const status = cmd === 'approve' ? 'approved' : 'draft';
  const res = await fetch(`${baseUrl}/api/review/words/${encodeURIComponent(arg)}/status`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ status }),
  });
  const data = await res.json();
  if (!res.ok) {
    console.error(data.error || `HTTP ${res.status}`);
    process.exit(1);
  }
  console.log(`Updated ${arg} -> ${status}`);
} else {
  console.log('Usage: node scripts/review-word.mjs <list | approve <id> | draft <id>>');
  process.exit(1);
}
