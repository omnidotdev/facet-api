// TODO: Switch back to testcontainers once Bun compatibility is confirmed
// @see https://github.com/testcontainers/testcontainers-node/issues/807
// The issue is marked resolved but still hangs with Bun as of testcontainers v11.11.0

import {
  OWNER_LABEL_SUFFIXES,
  currentOwner,
  isOrphanedContainer,
  ownerLabels,
  publishedLoopbackPort,
} from "./containerOwner";

/**
 * Label key on this repo's test containers. Its value is the owning test
 * process's pid, and labels beside it (`.host`, `.pidns`, `.boot-id`) say
 * where that pid lives (see containerOwner), so the orphan cleanup removes
 * only containers whose run has verifiably exited, never a concurrent run's
 * live database.
 *
 * A new key: the cleanup before owner labels removed every container
 * carrying the old one (`facet-api-test`), whatever its owner, so a checkout
 * still on that code would delete this run's live database if it carried it
 */
const CONTAINER_LABEL = "facet-api.test-db";
const POSTGRES_IMAGE = "postgres:16-alpine";
const POSTGRES_USER = "test";
const POSTGRES_PASSWORD = "test";
const POSTGRES_DB = "facet_api_test";
// Per-run container name so concurrent test runs (this repo and other services
// on the same machine) never collide on a fixed name. Removal goes by the
// container ID that `docker run -d` prints, except when docker run fails,
// before an ID exists. Docker picks each run's host port while binding it
// (`-p 127.0.0.1::5432`), so runs never share a port either
const RUN_ID = `${process.pid}-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const CONTAINER_NAME = `facet-api-test-postgres-${RUN_ID}`;


interface PostgresContainer {
  getConnectionUri: () => string;
  stop: () => Promise<void>;
}

let container: PostgresContainer | null = null;

/**
 * Wait for PostgreSQL to be ready to accept connections.
 * Uses pg_isready first, then verifies with an actual query.
 */
const waitForPostgres = async (
  containerName: string,
  timeoutMs = 30000,
): Promise<void> => {
  const startTime = Date.now();

  // Wait for pg_isready
  while (Date.now() - startTime < timeoutMs) {
    const result = Bun.spawnSync({
      cmd: [
        "docker",
        "exec",
        containerName,
        "pg_isready",
        "-h",
        "127.0.0.1",
        "-U",
        POSTGRES_USER,
        "-d",
        POSTGRES_DB,
        "-p",
        "5432",
      ],
    });

    if (result.exitCode === 0) {
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  // Verify with actual query to ensure database is ready
  while (Date.now() - startTime < timeoutMs) {
    const result = Bun.spawnSync({
      cmd: [
        "docker",
        "exec",
        containerName,
        "psql",
        "-h",
        "127.0.0.1",
        "-U",
        POSTGRES_USER,
        "-d",
        POSTGRES_DB,
        "-p",
        "5432",
        "-c",
        "SELECT 1",
      ],
    });

    if (result.exitCode === 0) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`PostgreSQL not ready after ${timeoutMs}ms`);
};

/** Whether a process with this pid is still running */
const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Clean up this repo's test containers left behind by runs that have exited.
 * Only containers that have exited or died, and running ones whose owner is
 * verifiably gone (started on this host, in this pid namespace, since this
 * boot, by a pid no longer running), are removed, so concurrent runs keep
 * their databases even when they share the Docker daemon from another machine
 * or pid namespace (see containerOwner)
 */
export const cleanupOrphanedContainers = async (): Promise<void> => {
  try {
    const result = Bun.spawnSync({
      cmd: [
        "docker",
        "ps",
        "-a",
        "--filter",
        `label=${CONTAINER_LABEL}`,
        "--format",
        [
          "{{.ID}}",
          "{{.State}}",
          `{{.Label "${CONTAINER_LABEL}"}}`,
          ...Object.values(OWNER_LABEL_SUFFIXES).map(
            (suffix) => `{{.Label "${CONTAINER_LABEL}.${suffix}"}}`,
          ),
        ].join("\t"),
      ],
    });

    const self = currentOwner();
    const containerIds = result.stdout
      .toString()
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [
          id = "",
          state = "",
          pid = "",
          host = "",
          pidNamespace = "",
          bootId = "",
        ] = line.split("\t");
        return { id, state, pid, host, pidNamespace, bootId };
      })
      .filter(
        (listed) =>
          listed.id && isOrphanedContainer(listed, self, isProcessAlive),
      )
      .map((listed) => listed.id);

    if (containerIds.length > 0) {
      console.log(
        `[preload] Removing ${containerIds.length} orphaned container(s)...`,
      );
      Bun.spawnSync({
        cmd: ["docker", "rm", "-f", ...containerIds],
      });
    }
  } catch {
    // Ignore errors - cleanup is best-effort
  }
};

/**
 * Fail fast when this run's container is not running. A container that died
 * (its port taken, a crash) must stop the run, never leave the tests to reach
 * some other database
 */
const assertRunning = (containerId: string): void => {
  const result = Bun.spawnSync({
    cmd: ["docker", "inspect", "-f", "{{.State.Running}}", containerId],
  });
  if (result.stdout.toString().trim() !== "true") {
    throw new Error(`Test Postgres container ${containerId} is not running`);
  }
};

/**
 * Start a PostgreSQL container for testing using Docker directly.
 * Publishes its port on loopback only, at a port Docker picks.
 */
export const startPostgresContainer = async (): Promise<PostgresContainer> => {
  // Start the container, publishing Postgres on loopback
  const startResult = Bun.spawnSync({
    cmd: [
      "docker",
      "run",
      "-d",
      "--name",
      CONTAINER_NAME,
      ...Object.entries(ownerLabels(CONTAINER_LABEL, currentOwner())).flatMap(
        ([key, value]) => ["--label", `${key}=${value}`],
      ),
      "-p",
      "127.0.0.1::5432",
      "-e",
      `POSTGRES_USER=${POSTGRES_USER}`,
      "-e",
      `POSTGRES_PASSWORD=${POSTGRES_PASSWORD}`,
      "-e",
      `POSTGRES_DB=${POSTGRES_DB}`,
      "-e",
      "POSTGRES_HOST_AUTH_METHOD=trust",
      POSTGRES_IMAGE,
    ],
  });

  if (startResult.exitCode !== 0) {
    // A failed `docker run -d` can still leave the container behind (stuck in
    // `created`, which the orphan cleanup never removes). The name is unique
    // to this run, so removing by it is safe
    Bun.spawnSync({ cmd: ["docker", "rm", "-f", CONTAINER_NAME] });
    throw new Error(
      `Failed to start PostgreSQL container: ${startResult.stderr.toString()}`,
    );
  }

  // The ID `docker run -d` printed names exactly this run's container, so
  // teardown never touches another run's database
  const containerId = startResult.stdout.toString().trim();
  if (!/^[0-9a-f]{12,64}$/.test(containerId)) {
    // The name is unique to this run, so removing by it is safe here
    Bun.spawnSync({ cmd: ["docker", "rm", "-f", CONTAINER_NAME] });
    throw new Error(
      `Unexpected container ID from docker run: ${JSON.stringify(containerId)}`,
    );
  }

  // Reaper: remove the container once this process exits, however it exits.
  // `bun test` emits no `exit` event, and a hook that times out or a killed
  // run skips the test's teardown. Limits: Ctrl-C kills the whole process
  // group, the reaper included, and a pid reused within its ~1s poll keeps it
  // waiting on the new process
  Bun.spawn({
    cmd: [
      "sh",
      "-c",
      `while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; docker rm -f ${containerId} >/dev/null 2>&1`,
    ],
    stdio: ["ignore", "ignore", "ignore"],
  }).unref();

  // The port Docker bound for this container, in the same step that published
  // it, so the tests reach this run's database and no other
  const port = publishedLoopbackPort(
    Bun.spawnSync({
      cmd: ["docker", "port", containerId, "5432/tcp"],
    }).stdout.toString(),
  );
  if (!port) {
    Bun.spawnSync({ cmd: ["docker", "rm", "-f", containerId] });
    throw new Error(`No loopback port published for container ${containerId}`);
  }

  const connectionUri = `postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${port}/${POSTGRES_DB}`;

  // Tracked before the wait, so a start that never becomes ready is still
  // torn down
  container = {
    getConnectionUri: () => connectionUri,
    stop: async () => {
      Bun.spawnSync({ cmd: ["docker", "rm", "-f", containerId] });
    },
  };

  // Wait for PostgreSQL to be ready
  assertRunning(containerId);
  await waitForPostgres(containerId);
  assertRunning(containerId);

  return container;
};

/**
 * Get the running container instance.
 */
export const getContainer = (): PostgresContainer | null => container;

/**
 * Stop the PostgreSQL container.
 */
export const stopPostgresContainer = async (): Promise<void> => {
  if (container) {
    await container.stop();
    container = null;
  }
};
