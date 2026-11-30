/**
 * Сквозной тест: собранный сервер запускается из конфига клиента или
 * с идентификатором окна от VS Code, находит окно в реестре и выполняет
 * команду в нём. Реестр лежит во временном домашнем каталоге.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { windowRegistryDir } from "../src/windowRegistry.js";
import { registerWindow, startChannel, type FakeChannel } from "./helpers/fakeWindow.js";

const SERVER = fileURLToPath(new URL("../src/index.js", import.meta.url));

/**
 * Запускает сервер с домашним каталогом и папкой агента.
 *
 * @param home — домашний каталог с реестром окон
 * @param folder — каталог, из которого запускается сервер
 * @param windowId — окно из определения сервера в VS Code
 * @returns подключённый клиент MCP
 */
async function startServer(home: string, folder: string, windowId?: string): Promise<Client> {
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [SERVER],
		cwd: folder,
		env: {
			HOME: home,
			USERPROFILE: home,
			MCP_1C_LOG_LEVEL: "error",
			MCP_1C_WINDOW_WAIT_MS: "0",
			MCP_1C_WAIT_TIMEOUT_MS: "90000",
			...(windowId ? { MCP_1C_WINDOW: windowId } : {}),
		},
		stderr: "ignore",
	});
	const client = new Client({ name: "test", version: "1" });
	await client.connect(transport);
	return client;
}

describe("запуск MCP-сервера по stdio", () => {
	let home: string;
	let project: string;
	let channel: FakeChannel;
	const params = { action: "listIssues", filters: { severity: ["warning", "error"] }, detail: "full" };
	const range = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } };
	const data = { action: params.action, incomplete: false, result: {
		status: "ready", projectKey: "C:/work/erp", checkMode: "all", total: 101, hasMore: true, nextCursor: "marker",
		items: Array.from({ length: 100 }, (_, index) => ({
			issueId: "item-" + index, ruleId: "test", sourceKey: "src", message: "",
			file: "src/Test.bsl", range,
		})),
		rules: { test: { title: "Rule", area: "bsl", category: "style", severity: "warning", description: "Rule description" } },
	} };
	data.result.items[0].message = "ё".repeat(95_000 - JSON.stringify(data).length);
	const pending = { action: params.action, incomplete: true, result: {
		status: "pending", projectKey: data.result.projectKey, checkMode: "all", message: "Проверка выполняется",
	} };
	const error = { action: params.action, error: { code: "staleCursor", message: "Повторите без курсора" }, result: {
		status: "error", projectKey: data.result.projectKey, checkMode: "all",
	} };

	before(async () => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-home-"));
		project = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-project-"));
		channel = await startChannel((request) => {
			if (request.method === "listCommands") {
				return { result: { descriptors: [
					{ id: "1c-platform-tools.env.status", title: "Состояние окружения", supportsWait: true },
					...["describe", "manage", "getIssues"].map(name => ({
						id: `1c-platform-tools.codeStyle.${name}`, title: `Code Style ${name}`, supportsWait: true,
					})),
				] } };
			}
			if (request.params?.commandId === "1c-platform-tools.codeStyle.manage") {
				return { result: { ok: true, commandResult: {
					success: true, exitCode: 0, stdout: "", stderr: "", data: { changedCount: 1 },
				} } };
			}
			if (request.params?.commandId === "1c-platform-tools.codeStyle.getIssues") {
				const options = (request.params.args as { params: { cursor?: string } }[])[0];
				if (options.params.cursor === "unknown-project") {
					return { error: { code: "PROJECT_NOT_FOUND", message: "Проект не найден" } };
				}
				const reply = options.params.cursor === "expired" ? error : options.params.cursor === "marker" ? data : pending;
				const failed = reply === error;
				return { result: { ok: true, commandResult: {
					success: !failed, exitCode: failed ? 1 : 0, stdout: "", stderr: failed ? error.error.message : "", data: reply,
				} } };
			}
			return { result: { ok: true, commandResult: { success: true, exitCode: 0, stdout: "профиль dev", stderr: "" } } };
		});
	});

	after(async () => {
		await channel.close();
		fs.rmSync(home, { recursive: true, force: true });
		fs.rmSync(project, { recursive: true, force: true });
	});

	it("без окна с проектом вместо инструментов заглушка с причиной", async () => {
		const client = await startServer(home, project);
		try {
			const { tools } = await client.listTools();
			assert.deepStrictEqual(tools.map((tool) => tool.name), ["onec_platform_tools_status"]);

			const answer = await client.callTool({ name: "onec_platform_tools_status", arguments: {} });
			assert.strictEqual(answer.isError, true);
			assert.match(JSON.stringify(answer.content), /WINDOW_NOT_FOUND/);
		} finally {
			await client.close();
		}
	});

	it("находит окно по каталогу запуска и выполняет команду в нём", async () => {
		registerWindow(windowRegistryDir(home), { id: "erp", pipe: channel.pipe, folders: [project] });
		const client = await startServer(home, project);
		try {
			const { tools } = await client.listTools();
			assert.deepStrictEqual(tools.map((tool) => tool.name).sort(),
				["codeStyle_describe", "codeStyle_getIssues", "codeStyle_manage", "env_status", "onec_platform_tools_status"]);

			const answer = await client.callTool({ name: "env_status", arguments: {} });
			assert.notStrictEqual(answer.isError, true);
			assert.match(JSON.stringify(answer.content), /профиль dev/);

			const call = channel.requests.find((request) => request.method === "executeCommand");
			assert.strictEqual(call?.token, "token-erp");
			assert.strictEqual(call?.params?.commandId, "1c-platform-tools.env.status");
		} finally {
			await client.close();
		}
	});

	it("публикует схему Code Style и передаёт вложенные параметры неизменными", async () => {
		registerWindow(windowRegistryDir(home), { id: "erp", pipe: channel.pipe, folders: [project] });
		const client = await startServer(home, project);
		try {
			const { tools } = await client.listTools();
			for (const name of ["codeStyle_describe", "codeStyle_manage", "codeStyle_getIssues"]) {
				const schema = tools.find(tool => tool.name === name)?.inputSchema;
				assert.deepStrictEqual(Object.keys(schema?.properties ?? {}).sort(), ["params", "projectPath", "wait"]);
				assert.match(JSON.stringify(schema?.properties?.params), /"type":"object"/);
				assert.doesNotMatch(JSON.stringify(schema), /"propertyNames"/);
			}

			const before = channel.requests.length;
			const invalid = await client.callTool({ name: "codeStyle_manage", arguments: { params: "{}" } });
			assert.strictEqual(invalid.isError, true);
			assert.strictEqual(channel.requests.length, before);

			const params = { action: "otherAction", changes: [{ group: { key: "queries" }, enabled: false }],
				values: [1, null, true], ["__proto__"]: null };
			const answer = await client.callTool({ name: "codeStyle_manage", arguments: { params, projectPath: project } });
			assert.notStrictEqual(answer.isError, true);
			assert.match(JSON.stringify(answer.content), /changedCount/);
			const call = channel.requests.at(-1);
			assert.strictEqual(call?.method, "executeCommand");
			assert.strictEqual(call?.params?.commandId, "1c-platform-tools.codeStyle.manage");
			assert.strictEqual(call?.params?.projectPath, project);
			assert.deepStrictEqual(call?.params?.args, [{ params, wait: true }]);

		} finally {
			await client.close();
		}
	});

	it("ID-023-04-0015: stdio сохраняет pending, большой ready, error и транспортный отказ", async () => {
		registerWindow(windowRegistryDir(home), { id: "erp", pipe: channel.pipe, folders: [project] });
		const client = await startServer(home, project);
		try {
			assert.strictEqual(JSON.stringify(data).length, 95_000);
			assert.ok(JSON.stringify(data, null, 2).length > 100_000);
			for (const [cursor, expected] of [[undefined, pending], ["marker", data], ["expired", error]] as const) {
				const payload = cursor ? { ...params, cursor } : params;
				const answer = await client.callTool(
					{ name: "codeStyle_getIssues", arguments: { params: payload, projectPath: project } },
					undefined, { timeout: 90_000 },
				);
				assert.strictEqual(Boolean(answer.isError), expected === error);
				const output = (answer.content as { text: string }[])[0].text;
				assert.deepStrictEqual(JSON.parse(output.split("\nДанные:\n")[1]), expected);
				assert.deepStrictEqual(channel.requests.at(-1)?.params?.args, [{ params: payload, wait: true }]);
			}
			const failed = await client.callTool({ name: "codeStyle_getIssues",
				arguments: { params: { ...params, cursor: "unknown-project" }, projectPath: project } });
			assert.strictEqual(failed.isError, true);
			assert.match(JSON.stringify(failed.content), /PROJECT_NOT_FOUND/);
			assert.doesNotMatch(JSON.stringify(failed.content), /Данные:/);
		} finally {
			await client.close();
		}
	});

	it("при запуске из VS Code выполняет команду в указанном окне, даже если cwd относится к другому", async () => {
		const registry = windowRegistryDir(home);
		registerWindow(registry, { id: "erp", pipe: channel.pipe, folders: [project] });
		registerWindow(registry, { id: "vscode", pipe: channel.pipe, folders: [path.join(home, "vscode")] });
		const client = await startServer(home, project, "vscode");
		try {
			const answer = await client.callTool({ name: "env_status", arguments: {} });
			assert.notStrictEqual(answer.isError, true);
			const call = channel.requests.at(-1);
			assert.strictEqual(call?.method, "executeCommand");
			assert.strictEqual(call?.token, "token-vscode");
		} finally {
			await client.close();
		}
	});
});
