export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { installNoaaIntermediate } = await import("./lib/noaa-ca");
    installNoaaIntermediate();
  }
}
