import {
  AsyncKeyedMutex,
  readJsonFileOrDefault,
  writeJsonAtomic,
} from "./file-lock";

/** Status lifecycle of a task in {@link SharedTaskGraph}. */
export type TaskStatus = "pending" | "in_progress" | "completed" | "failed";

/** Configuration for {@link SharedTaskGraph}. */
export interface SharedTaskGraphOptions {
  filePath: string;
}

/** Input payload for adding a task node to {@link SharedTaskGraph}. */
export interface AddTaskInput {
  id: string;
  title: string;
  dependsOn?: string[];
}

/** Persisted task node inside {@link SharedTaskGraph}. */
export interface TaskNode {
  id: string;
  title: string;
  dependsOn: string[];
  status: TaskStatus;
  assigneeWorkerId?: string;
  result?: unknown;
  error?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

interface TaskGraphFileSchema {
  tasks: Record<string, TaskNode>;
}

/** Error thrown when adding a task would introduce a dependency cycle. */
export class CyclicDependencyError extends Error {
  readonly taskId: string;
  readonly cycle: string[];

  constructor(taskId: string, cycle: string[]) {
    super(
      `Adding task '${taskId}' introduces cyclic dependency: ${cycle.join(" -> ")}`,
    );
    this.name = "CyclicDependencyError";
    this.taskId = taskId;
    this.cycle = cycle;
  }
}

/** Error thrown when claiming a task whose upstream dependencies are not completed or when adding a task with missing dependencies. */
export class TaskDependencyError extends Error {
  readonly taskId: string;
  readonly unmetDependencies: string[];

  constructor(
    taskId: string,
    unmetDependencies: string[],
    message?: string,
  ) {
    super(
      message ??
        `Task '${taskId}' has unmet dependencies: ${unmetDependencies.join(", ")}`,
    );
    this.name = "TaskDependencyError";
    this.taskId = taskId;
    this.unmetDependencies = unmetDependencies;
  }
}

/** Error thrown when referencing a task ID that does not exist in the graph. */
export class TaskNotFoundError extends Error {
  readonly taskId: string;

  constructor(taskId: string) {
    super(`Task '${taskId}' not found`);
    this.name = "TaskNotFoundError";
    this.taskId = taskId;
  }
}

/** Error thrown when a task cannot be claimed or transitioned due to its current status. */
export class TaskConflictError extends Error {
  readonly taskId: string;
  readonly status: TaskStatus;

  constructor(taskId: string, status: TaskStatus, message?: string) {
    super(message ?? `Task '${taskId}' is already '${status}'`);
    this.name = "TaskConflictError";
    this.taskId = taskId;
    this.status = status;
  }
}

function cloneTask(task: TaskNode): TaskNode {
  return {
    ...task,
    dependsOn: [...task.dependsOn],
  };
}

/** Detects any cycle in `adjacency` using 3-color DFS, returning the cycle path if found. */
function findCycleDfs(
  adjacency: Map<string, readonly string[]>,
): string[] | null {
  const state = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];

  const dfs = (nodeId: string): string[] | null => {
    state.set(nodeId, "visiting");
    stack.push(nodeId);

    const deps = adjacency.get(nodeId) ?? [];
    for (const depId of deps) {
      const depState = state.get(depId);
      if (depState === "visiting") {
        const startIdx = stack.indexOf(depId);
        return [...stack.slice(startIdx), depId];
      }
      if (!depState && adjacency.has(depId)) {
        const found = dfs(depId);
        if (found) return found;
      }
    }

    stack.pop();
    state.set(nodeId, "visited");
    return null;
  };

  for (const nodeId of adjacency.keys()) {
    if (!state.has(nodeId)) {
      const cycle = dfs(nodeId);
      if (cycle) return cycle;
    }
  }
  return null;
}

/**
 * File-locked, atomic JSON task DAG with DFS cycle detection and dependency gating.
 */
export class SharedTaskGraph {
  readonly filePath: string;
  private readonly mutex = new AsyncKeyedMutex();

  constructor(options: SharedTaskGraphOptions | string) {
    this.filePath = typeof options === "string" ? options : options.filePath;
  }

  private async readGraph(): Promise<TaskGraphFileSchema> {
    const data = await readJsonFileOrDefault<TaskGraphFileSchema>(
      this.filePath,
      { tasks: {} },
    );
    return {
      tasks: data.tasks && typeof data.tasks === "object" ? data.tasks : {},
    };
  }

  /** Adds a new task node after validating dependency existence and rejecting duplicates and cycles. */
  async addTask(input: AddTaskInput): Promise<TaskNode> {
    const [added] = await this.addTasks([input]);
    return added!;
  }

  /** Atomically adds a batch of task nodes after validating existence, duplicates, and DAG acyclicity. */
  async addTasks(inputs: readonly AddTaskInput[]): Promise<TaskNode[]> {
    if (inputs.length === 0) {
      return [];
    }

    const normalized = inputs.map((input) => {
      const id = input.id.trim();
      const title = input.title.trim();
      if (!id || !title) {
        throw new Error("Task requires non-empty 'id' and 'title'");
      }
      const dependsOn = Array.from(
        new Set((input.dependsOn ?? []).map((d) => d.trim()).filter(Boolean)),
      );
      return { id, title, dependsOn };
    });

    const batchIds = new Set<string>();
    for (const item of normalized) {
      if (batchIds.has(item.id)) {
        throw new Error(`Duplicate task '${item.id}' in batch`);
      }
      batchIds.add(item.id);
    }

    return this.mutex.runExclusive(this.filePath, async () => {
      const graph = await this.readGraph();

      for (const item of normalized) {
        if (graph.tasks[item.id]) {
          throw new Error(`Task '${item.id}' already exists`);
        }
        if (item.dependsOn.includes(item.id)) {
          throw new CyclicDependencyError(item.id, [item.id, item.id]);
        }
      }

      for (const item of normalized) {
        const missing = item.dependsOn.filter(
          (depId) => !graph.tasks[depId] && !batchIds.has(depId),
        );
        if (missing.length > 0) {
          throw new TaskDependencyError(
            item.id,
            missing,
            `Task '${item.id}' references missing dependencies: ${missing.join(", ")}`,
          );
        }
      }

      const adjacency = new Map<string, readonly string[]>();
      for (const [taskId, node] of Object.entries(graph.tasks)) {
        adjacency.set(taskId, node.dependsOn);
      }
      for (const item of normalized) {
        adjacency.set(item.id, item.dependsOn);
      }

      const cycle = findCycleDfs(adjacency);
      if (cycle) {
        const culprit = normalized.find((n) => cycle.includes(n.id))?.id ?? normalized[0]!.id;
        throw new CyclicDependencyError(culprit, cycle);
      }

      const now = Date.now();
      const created: TaskNode[] = [];
      for (const item of normalized) {
        const node: TaskNode = {
          id: item.id,
          title: item.title,
          dependsOn: item.dependsOn,
          status: "pending",
          createdAt: now,
          updatedAt: now,
        };
        graph.tasks[item.id] = node;
        created.push(cloneTask(node));
      }

      await writeJsonAtomic(this.filePath, graph);
      return created;
    });
  }

  /** Claims a `pending` task for `workerId` once all dependencies are `"completed"`. */
  async claimTask(taskId: string, workerId: string): Promise<TaskNode> {
    const normalizedWorkerId = workerId.trim();
    if (!normalizedWorkerId) {
      throw new Error("claimTask requires a non-empty workerId");
    }
    return this.mutex.runExclusive(this.filePath, async () => {
      const graph = await this.readGraph();
      const task = graph.tasks[taskId];
      if (!task) {
        throw new TaskNotFoundError(taskId);
      }
      if (task.status !== "pending") {
        throw new TaskConflictError(taskId, task.status);
      }

      const unmet = task.dependsOn.filter(
        (depId) => graph.tasks[depId]?.status !== "completed",
      );
      if (unmet.length > 0) {
        throw new TaskDependencyError(taskId, unmet);
      }

      task.status = "in_progress";
      task.assigneeWorkerId = normalizedWorkerId;
      task.updatedAt = Date.now();
      await writeJsonAtomic(this.filePath, graph);
      return cloneTask(task);
    });
  }

  /** Transitions an `"in_progress"` task to `"completed"` with optional structured result. */
  async completeTask(taskId: string, result?: unknown): Promise<TaskNode> {
    return this.mutex.runExclusive(this.filePath, async () => {
      const graph = await this.readGraph();
      const task = graph.tasks[taskId];
      if (!task) {
        throw new TaskNotFoundError(taskId);
      }
      if (task.status !== "in_progress") {
        throw new TaskConflictError(
          taskId,
          task.status,
          `Cannot complete task '${taskId}' from status '${task.status}' (must be 'in_progress')`,
        );
      }
      const now = Date.now();
      task.status = "completed";
      task.result = result;
      task.completedAt = now;
      task.updatedAt = now;
      await writeJsonAtomic(this.filePath, graph);
      return cloneTask(task);
    });
  }

  /** Transitions an `"in_progress"` task to `"failed"` with an error message. */
  async failTask(taskId: string, error: string): Promise<TaskNode> {
    return this.mutex.runExclusive(this.filePath, async () => {
      const graph = await this.readGraph();
      const task = graph.tasks[taskId];
      if (!task) {
        throw new TaskNotFoundError(taskId);
      }
      if (task.status !== "in_progress") {
        throw new TaskConflictError(
          taskId,
          task.status,
          `Cannot fail task '${taskId}' from status '${task.status}' (must be 'in_progress')`,
        );
      }
      task.status = "failed";
      task.error = error;
      task.updatedAt = Date.now();
      await writeJsonAtomic(this.filePath, graph);
      return cloneTask(task);
    });
  }

  /** Returns all `"pending"` tasks whose dependencies are all `"completed"`. */
  async getReadyTasks(): Promise<TaskNode[]> {
    return this.mutex.runExclusive(this.filePath, async () => {
      const graph = await this.readGraph();
      return Object.values(graph.tasks)
        .filter(
          (task) =>
            task.status === "pending" &&
            task.dependsOn.every(
              (depId) => graph.tasks[depId]?.status === "completed",
            ),
        )
        .map(cloneTask);
    });
  }

  /** Lists all tasks persisted in the DAG. */
  async listTasks(): Promise<TaskNode[]> {
    return this.mutex.runExclusive(this.filePath, async () => {
      const graph = await this.readGraph();
      return Object.values(graph.tasks).map(cloneTask);
    });
  }
}
