/** Preserve existing infrastructure/queues while updating only application containers. */
export {};
async function compose(args: string[], timeout = 300000) {
  const child = Bun.spawn(['docker','compose','--profile','app',...args], { stdin:'ignore',stdout:'inherit',stderr:'inherit' });
  const timer = setTimeout(() => child.kill(), timeout);
  try { if (await child.exited !== 0) throw new Error(`Container startup failed at ${args[0]}`); }
  finally { clearTimeout(timer); }
}
try {
  await compose(['up','-d','--no-recreate','--wait','--wait-timeout','240','postgres','localstack','keycloak']);
  await compose(['build','auth-setup','setup','api','worker']);
  await compose(['run','--rm','--no-deps','auth-setup']);
  await compose(['run','--rm','--no-deps','setup']);
  await compose(['up','-d','--no-deps','--wait','--wait-timeout','120','api','worker']);
  console.log('Container API ready at http://localhost:3000; worker is running.');
} catch (error) { console.error(error instanceof Error ? error.message : 'Container startup failed'); process.exitCode=1; }
