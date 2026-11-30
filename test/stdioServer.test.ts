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
				const message = "Получение нарушений Code Style пока не реализовано";
				return { result: { ok: true, commandResult: {
					success: false, exitCode: 1, stdout: "", stderr: message, data: { error: { code: "notImplemented", message } },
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

			const issues = await client.callTool({ name: "codeStyle_getIssues", arguments: {} });
			assert.strictEqual(issues.isError, true);
			assert.match(JSON.stringify(issues.content), /notImplemented/);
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
