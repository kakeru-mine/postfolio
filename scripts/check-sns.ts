// Runs the daily SNS fetch check from this machine and prints the report.
// Exits with 1 when a platform is broken or running on a fallback.
import { checkSnsHealth, formatHealthReport } from "../src/lib/sns-health";

async function main() {
  const health = await checkSnsHealth();
  const { subject, text } = formatHealthReport(health);
  console.log(`${subject}\n\n${text}`);
  process.exit(
    health.some((h) => h.status === "broken" || h.status === "fallback")
      ? 1
      : 0,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
