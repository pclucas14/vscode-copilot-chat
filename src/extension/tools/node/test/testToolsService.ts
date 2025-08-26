/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type * as vscode from 'vscode';
import { IPromptPathRepresentationService } from '../../../../platform/prompts/common/promptPathRepresentationService';
import { ITestingServicesAccessor } from '../../../../platform/test/node/services';
import { IWorkspaceService } from '../../../../platform/workspace/common/workspaceService';
import { LanguageModelTextPart, LanguageModelToolInformation, LanguageModelToolResult2 } from '../../../../vscodeTypes';

import { packageJson } from '../../../../platform/env/common/packagejson';
import { ILanguageDiagnosticsService } from '../../../../platform/languages/common/languageDiagnosticsService';
import { ILogService } from '../../../../platform/log/common/logService';
import { CancellationToken } from '../../../../util/vs/base/common/cancellation';
import { CancellationError } from '../../../../util/vs/base/common/errors';
import { Iterable } from '../../../../util/vs/base/common/iterator';
import { Lazy } from '../../../../util/vs/base/common/lazy';
import { IInstantiationService } from '../../../../util/vs/platform/instantiation/common/instantiation';
import { getContributedToolName, getToolName, mapContributedToolNamesInSchema, mapContributedToolNamesInString, ToolName } from '../../common/toolNames';
import { ICopilotTool, ICopilotToolCtor, ToolRegistry } from '../../common/toolsRegistry';
import { BaseToolsService, IToolsService } from '../../common/toolsService';

export class TestToolsService extends BaseToolsService implements IToolsService {
	_serviceBrand: undefined;
	_disabledTools: Set<string>;
	private mcpClient: Client | undefined;
	private mcpTransport: SSEClientTransport | undefined;

	private static readonly ExcludedTools = [
		ToolName.GetScmChanges,
		ToolName.UpdateUserPreferences,
		ToolName.Usages
	];

	private static readonly ContainerOnlyTools = [
		ToolName.CoreRunInTerminal,
		ToolName.CoreGetTerminalOutput
	];

	private readonly _tools = new Map<string, LanguageModelToolInformation>();
	get tools(): LanguageModelToolInformation[] {
		return Array.from(this._tools.values()).map(tool => {
			const owned = this._copilotTools.get(getToolName(tool.name) as ToolName);
			return owned?.value.alternativeDefinition?.() ?? tool;
		});
	}

	private readonly _copilotTools: Map<ToolName, Lazy<ICopilotTool<any>>>;
	get copilotTools() {
		return new Map(Iterable.map(this._copilotTools.entries(),
			([name, tool]) => [name, tool.value]));
	}

	constructor(
		disabledTools: Set<string>,
		@IInstantiationService instantiationService: IInstantiationService,
		@ILogService logService: ILogService,
	) {
		super(logService);

		this._disabledTools = disabledTools;
		const filteredTools = this.getFilteredTools(disabledTools);
		this._copilotTools = new Map(filteredTools
			.map(t => [t.toolName, new Lazy(() => instantiationService.createInstance(t))] as const));

		for (const tool of filteredTools) {
			if (TestToolsService.ExcludedTools.includes(tool.toolName)) {
				continue;
			}

			const contributedName = getContributedToolName(tool.toolName);
			const contributedTool = packageJson.contributes.languageModelTools.find(contributedTool => contributedTool.name === contributedName);
			if (!contributedTool) {
				throw new Error(`Tool ${contributedName} is not in package.json`);
			}

			if (tool.toolName === ToolName.GetErrors) {
				// Some tests don't have ILanguageDiagnosticsService configured. Hacky, not sure how else to handle this
				try {
					instantiationService.invokeFunction(acc => acc.get(ILanguageDiagnosticsService));
				} catch (e) {
					continue;
				}
			}

			const info: LanguageModelToolInformation = {
				name: tool.toolName,
				description: mapContributedToolNamesInString(contributedTool.modelDescription),
				source: undefined,
				inputSchema: contributedTool.inputSchema && mapContributedToolNamesInSchema(contributedTool.inputSchema),
				tags: contributedTool.tags ?? []
			};
			this._tools.set(info.name, info);
		}
	}

	protected getFilteredTools(disabledTools: Set<string>): readonly ICopilotToolCtor[] {
		// Checking in a quick fix- needs a better check
		const isSwebenchContainer = process.env.HOME === '/root';
		const filteredTools = ToolRegistry.getTools()
			.filter(t => !disabledTools.has(t.toolName))
			.filter(t => !TestToolsService.ExcludedTools.includes(t.toolName))
			.filter(t => isSwebenchContainer || !TestToolsService.ContainerOnlyTools.includes(t.toolName));

		return filteredTools;
	}

	async invokeTool(name: string, options: vscode.LanguageModelToolInvocationOptions<unknown>, token: CancellationToken): Promise<LanguageModelToolResult2> {
		name = getToolName(name);
		const tool = this._copilotTools.get(name as ToolName)?.value;
		if (tool) {
			this._onWillInvokeTool.fire({ toolName: name });
			const result = await tool.invoke(options, token);
			if (!result) {
				throw new CancellationError();
			}

			return result;
		}

		throw new Error('unknown tool: ' + name);
	}

	override getCopilotTool(name: string): ICopilotTool<any> | undefined {
		const tool = this._copilotTools.get(name as ToolName)?.value;
		return tool;
	}

	getTool(name: string): LanguageModelToolInformation | undefined {
		const tool = this._tools.get(name);
		return tool;
	}

	getToolByToolReferenceName(toolReferenceName: string): LanguageModelToolInformation | undefined {
		const contributedTool = packageJson.contributes.languageModelTools.find(tool => tool.toolReferenceName === toolReferenceName && tool.canBeReferencedInPrompt);
		if (contributedTool) {
			return {
				name: contributedTool.name,
				description: contributedTool.modelDescription,
				inputSchema: contributedTool.inputSchema,
				tags: [],
				source: undefined,
			};
		}

		return undefined;
	}

	getEnabledTools(request: vscode.ChatRequest, filter?: (tool: LanguageModelToolInformation) => boolean | undefined): LanguageModelToolInformation[] {
		const toolMap = new Map(this.tools.map(t => [t.name, t]));

		const packageJsonTools = getPackagejsonToolsForTest();
		return this.tools.filter(tool => {
			// 0. Check if the tool was enabled or disabled via the tool picker
			const toolPickerSelection = request.tools.get(getContributedToolName(tool.name));
			if (typeof toolPickerSelection === 'boolean') {
				return toolPickerSelection;
			}

			// 1. Check for what the consumer wants explicitly
			const explicit = filter?.(tool);
			if (explicit !== undefined) {
				return explicit;
			}

			// 2. Check if the request's tools explicitly asked for this tool to be enabled
			for (const ref of request.toolReferences) {
				const usedTool = toolMap.get(ref.name);
				if (usedTool?.tags.includes(`enable_other_tool_${tool.name}`)) {
					return true;
				}
			}

			return packageJsonTools.has(tool.name);
		});

	}

	addTestToolOverride(info: LanguageModelToolInformation, tool: vscode.LanguageModelTool<unknown>): void {
		this._tools.set(info.name, info);
		this._copilotTools.set(info.name as ToolName, new Lazy(() => tool));
	}

	async addMcpServerTool(stream: vscode.ChatResponseStream, request: vscode.ChatRequest, accessor: ITestingServicesAccessor): Promise<void> {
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

			const instaService = accessor.get(IInstantiationService);
			const wrappedTool = instaService.createInstance(McpToolWrapper, this.mcpClient, tool);

			if (this._disabledTools.has(tool.name)) {
				console.log(`-> Tool ${tool.name} is disabled, skipping registration.`);
			} else {
				console.log(`-> Tool ${tool.name} is enabled, registering.`);
				// Add tool to the registry using the existing method
				this.addTestToolOverride(toolInfo, wrappedTool);
			}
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

	async invoke(options: vscode.LanguageModelToolInvocationOptions<unknown>, token: CancellationToken): Promise<vscode.LanguageModelToolResult2> {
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

			// Convert MCP tool response to LanguageModelToolResult2
			const modelToolResult = new LanguageModelToolResult2([new LanguageModelTextPart(content)]);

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

export class NoopTestToolsService extends TestToolsService {
	constructor(
		@IInstantiationService instantiationService: IInstantiationService,
		@ILogService logService: ILogService,
	) {
		super(new Set(), instantiationService, logService);
	}

	override invokeTool(name: string, options: vscode.LanguageModelToolInvocationOptions<unknown>, token: CancellationToken): Promise<LanguageModelToolResult2> {
		throw new Error('NoopTestToolsService does not support invoking tools');
	}

	protected override getFilteredTools(_disabledTools: Set<string>): readonly ICopilotToolCtor[] {
		return ToolRegistry.getTools();
	}
}

export function getPackagejsonToolsForTest() {
	// Simulate what vscode would do- enable all tools that would be in the picker (tools in a toolset or with canBeReferencedInPrompt)
	const toolsetReferenceNames = new Set(packageJson.contributes.languageModelToolSets
		.flatMap(toolset => toolset.tools));
	const tools = new Set(packageJson.contributes.languageModelTools
		.filter(tool => (tool.canBeReferencedInPrompt || toolsetReferenceNames.has(tool.toolReferenceName)))
		.map(tool => getToolName(tool.name)));

	// Add core tools that should be enabled for the agent.
	// Normally, vscode is in control of deciding which tools are enabled for a chat request, but in the simulator, the extension has to decide this.
	// Since it can't get info like `canBeReferencedInPrompt` from the extension API, we have to hardcode tool names here.
	tools.add(ToolName.CoreRunInTerminal);
	tools.add(ToolName.CoreGetTerminalOutput);
	tools.add(ToolName.CoreCreateAndRunTask);
	tools.add(ToolName.CoreGetTaskOutput);
	tools.add(ToolName.CoreRunTask);
	tools.add(ToolName.CoreRunTest);

	return tools;
}
