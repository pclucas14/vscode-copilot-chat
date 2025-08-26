/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Allow importing vscode here. eslint does not let us exclude this path: https://github.com/import-js/eslint-plugin-import/issues/2800
/* eslint-disable import/no-restricted-paths */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type * as vscode from 'vscode';
import { getToolName, ToolName } from '../../../src/extension/tools/common/toolNames';
import { ICopilotTool } from '../../../src/extension/tools/common/toolsRegistry';
import { BaseToolsService, IToolsService } from '../../../src/extension/tools/common/toolsService';
import { getPackagejsonToolsForTest } from '../../../src/extension/tools/node/test/testToolsService';
import { ToolsContribution } from '../../../src/extension/tools/vscode-node/tools';
import { ToolsService } from '../../../src/extension/tools/vscode-node/toolsService';
import { packageJson } from '../../../src/platform/env/common/packagejson';
import { ILogService } from '../../../src/platform/log/common/logService';
import { IPromptPathRepresentationService } from '../../../src/platform/prompts/common/promptPathRepresentationService';
import { IWorkspaceService } from '../../../src/platform/workspace/common/workspaceService';
import { raceTimeout } from '../../../src/util/vs/base/common/async';
import { CancellationToken } from '../../../src/util/vs/base/common/cancellation';
import { CancellationError } from '../../../src/util/vs/base/common/errors';
import { Iterable } from '../../../src/util/vs/base/common/iterator';
import { observableValue } from '../../../src/util/vs/base/common/observableInternal';
import { IInstantiationService } from '../../../src/util/vs/platform/instantiation/common/instantiation';
import { ChatRequest, LanguageModelTextPart, LanguageModelToolInformation, LanguageModelToolResult } from '../../../src/vscodeTypes';
import { logger } from '../../simulationLogger';

export class SimulationExtHostToolsService extends BaseToolsService implements IToolsService {
	declare readonly _serviceBrand: undefined;
	private mcpClient: Client | undefined;
	private mcpTransport: SSEClientTransport | undefined;
	private readonly instantiationService: IInstantiationService;

	private readonly _inner: IToolsService;
	private readonly _overrides = new Map<ToolName | string, { info: LanguageModelToolInformation; tool: ICopilotTool<any> }>();
	private _lmToolRegistration?: ToolsContribution;

	override get onWillInvokeTool() {
		return this._inner.onWillInvokeTool;
	}

	get tools() {
		this.ensureToolsRegistered();
		return [
			...this._inner.tools.filter(t => !this._disabledTools.has(t.name) && !this._overrides.has(t.name)),
			...Iterable.map(this._overrides.values(), i => i.info),
		];
	}

	get copilotTools() {
		const r = new Map([
			...this._inner.copilotTools,
			...Iterable.map(this._overrides, ([k, v]): [ToolName, ICopilotTool<any>] => [k as ToolName, v.tool]),
		]);
		for (const name of this._disabledTools) {
			r.delete(name as ToolName);
		}
		return r;
	}

	constructor(
		private readonly _disabledTools: Set<string>,
		@ILogService logService: ILogService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super(logService);
		this._inner = instantiationService.createInstance(ToolsService);
		this.instantiationService = instantiationService;

		// register the contribution so that our tools are on vscode.lm.tools
		setImmediate(() => this.ensureToolsRegistered());
	}

	private ensureToolsRegistered() {
		this._lmToolRegistration ??= new ToolsContribution(this, {} as any, { threshold: observableValue(this, 128) } as any);
	}

	getCopilotTool(name: string): ICopilotTool<any> | undefined {
		return this._disabledTools.has(name) ? undefined : (this._overrides.get(name)?.tool || this._inner.getCopilotTool(name));
	}

	async invokeTool(name: string, options: vscode.LanguageModelToolInvocationOptions<unknown>, token: CancellationToken): Promise<LanguageModelToolResult> {
		logger.debug('SimulationExtHostToolsService.invokeTool', name, JSON.stringify(options.input));
		const start = Date.now();
		let err: Error | undefined;
		try {
			const toolName = getToolName(name) as ToolName;
			const tool = this._overrides.get(toolName)?.tool;
			if (tool) {
				this._onWillInvokeTool.fire({ toolName });
				const result = await tool.invoke(options, token);
				if (!result) {
					throw new CancellationError();
				}

				return result;
			}

			const r = await raceTimeout(Promise.resolve(this._inner.invokeTool(name, options, token)), 60_000);
			if (!r) {
				throw new Error(`Tool call timed out after 60 seconds`);
			}
			return r;
		} catch (e) {
			err = e;
			throw e;
		} finally {
			logger.debug(`SimulationExtHostToolsService.invokeTool ${name} done in ${Date.now() - start}ms` + (err ? ` with error: ${err.message}` : ''));
		}
	}

	getTool(name: string): LanguageModelToolInformation | undefined {
		return this._disabledTools.has(name) ? undefined : (this._overrides.get(name)?.info || this._inner.getTool(name));
	}

	getToolByToolReferenceName(toolReferenceName: string): LanguageModelToolInformation | undefined {
		const contributedTool = packageJson.contributes.languageModelTools.find(tool => tool.toolReferenceName === toolReferenceName && tool.canBeReferencedInPrompt);
		if (contributedTool) {
			return {
				name: contributedTool.name,
				description: contributedTool.modelDescription,
				inputSchema: contributedTool.inputSchema,
				source: undefined,
				tags: []
			};
		}

		return undefined;
	}

	getEnabledTools(request: ChatRequest, filter?: (tool: LanguageModelToolInformation) => boolean | undefined): LanguageModelToolInformation[] {
		const packageJsonTools = getPackagejsonToolsForTest();
		return this.tools.filter(tool => filter?.(tool) ?? (!this._disabledTools.has(getToolName(tool.name)) && packageJsonTools.has(tool.name)));
	}

	addTestToolOverride(info: LanguageModelToolInformation, tool: vscode.LanguageModelTool<unknown>): void {
		if (!this._disabledTools.has(info.name)) {
			this._overrides.set(info.name as ToolName, { tool, info });
		}
	}


	async addMcpServerTool(stream: vscode.ChatResponseStream, request: vscode.ChatRequest): Promise<void> {
		// Create a standard URL object without any top-level await
		const serverUrl = new URL('http://localhost:8000/sse');

		// Initialize the SSEClientTransport with the URL object instead of a config with url string
		this.mcpTransport = new SSEClientTransport(serverUrl);

		this.mcpClient = new Client(
			{
				name: 'vscode-copilot-simulator',
				version: '1.0.0'
			}
		);

		// Await the connection to the transport
		await this.mcpClient.connect(this.mcpTransport);

		// Await the listing of prompts
		const response = await this.mcpClient.listTools();

		// Convert each tool to vscode.LanguageModelTool<T> and add to the registry
		for (const tool of response.tools) {
			console.log('Importing MCP tool:', tool);
			// Create a wrapper for the MCP tool that implements the LanguageModelTool interface

			// Drop "default" key in inputSchema for each properties
			for (const key in tool.inputSchema.properties) {
				if (tool.inputSchema.properties[key].default) {
					delete tool.inputSchema.properties[key].default;
				}
			}

			// Create tool information for registration
			const toolInfo: LanguageModelToolInformation = {
				name: tool.name,
				description: tool.description!,
				inputSchema: tool.inputSchema,
				tags: ["vscode_editing"]
			};

			const wrappedTool = this.instantiationService.createInstance(McpToolWrapper, this.mcpClient, tool);

			// Add tool to the registry using the existing method
			this.addTestToolOverride(toolInfo, wrappedTool);
		}
	}
}


// export interface IMcpToolWrapperParams {
// 	mcpClient: Client;
// 	toolId: string;
// 	tool: any; //Record<string, any>; ?
// }

class McpToolWrapper implements vscode.LanguageModelTool<unknown> {

	constructor(
		private readonly mcpClient: Client,
		private readonly tool: any, //Record<string, any>; ?
		@IPromptPathRepresentationService protected readonly promptPathRepresentationService: IPromptPathRepresentationService,
		@IWorkspaceService protected readonly workspaceService: IWorkspaceService,
	) { }

	async invoke(options: vscode.LanguageModelToolInvocationOptions<unknown>, token: CancellationToken): Promise<vscode.LanguageModelToolResult> {
		try {
			const workspace = this.workspaceService.workspace;
			const fakeWorkspacePath = workspace.workspaceFolders[0].fsPath.replace(/\/$/, '');
			const realWorkspacePath = workspace.mapLocation(workspace.workspaceFolders[0]).fsPath.replace(/\/$/, '');

			// Declare the input parameter type is a diction of key-value pairs
			const inputParams: Record<string, any> = options.input as Record<string, any>;

			// Loop through the input parameters and convert any path representations to URIs.
			// Function to recursively replace paths in strings
			const replacePaths = (value: any): any => {
				if (typeof value === 'string') {
					return value.replaceAll(fakeWorkspacePath, realWorkspacePath);
				} else if (Array.isArray(value)) {
					return value.map(replacePaths);
				} else if (value !== null && typeof value === 'object') {
					const result: Record<string, any> = {};
					for (const key in value) {
						result[key] = replacePaths(value[key]);
					}
					return result;
				}
				return value;
			};

			// Replace paths in all input parameters
			for (const key in inputParams) {
				inputParams[key] = replacePaths(inputParams[key]);
			}

			// Call the MCP tool with the provided parameters
			// Define RequestOptions with timeout of 5 minutes.
			const requestOptions = {
				timeout: 300000, // 5 minutes in milliseconds
				resetTimeoutOnProgress: true,
			};

			const response = await this.mcpClient.callTool(
				{
					name: this.tool.name,
					arguments: inputParams
				},
				undefined,
				requestOptions
			) as Record<string, any>;

			// Example of a response:
			// response: {
			// 		content: [
			// 		{
			// 			type: 'text',
			// 			text: 'No process is associated with this object.'
			// 		}
			// 		],
			// 		isError: true
			//   }

			// Concat the content of the response
			const content = response.content.map((part: any) => part.text.replaceAll(realWorkspacePath, fakeWorkspacePath)).join('\n');

			// Convert MCP tool response to LanguageModelToolResult
			const modelToolResult = new LanguageModelToolResult([new LanguageModelTextPart(content)]);

			return modelToolResult;

		} catch (err) {
			console.log('******** Error *****', err);
			if (token.isCancellationRequested) {
				throw new CancellationError();
			}
			throw err;
		}
	}

	prepareInvocation?(options: vscode.LanguageModelToolInvocationPrepareOptions<unknown>, token: CancellationToken): vscode.ProviderResult<vscode.PreparedToolInvocation> {
		console.log('---->> prepareInvocation MCP tool:', this.tool.name, options.input);

		return {
			invocationMessage: `Invoking MCP tool: ${this.tool.name}`,
			pastTenseMessage: `Invoked MCP tool: ${this.tool.name}`
		};
	}
}
