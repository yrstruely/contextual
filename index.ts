#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import fs from "fs/promises";
import path from "path";
import { Octokit } from "@octokit/rest";
import chokidar from "chokidar";

interface ContextSource {
  type: "github" | "local";
  path: string;
  githubToken?: string;
  owner?: string;
  repo?: string;
  branch?: string;
  watching?: boolean;
}

interface ContextFileMetadata {
  tags: string[];
  title?: string;
  description?: string;
}

interface ToolArguments {
  name?: string;
  type?: string;
  path?: string;
  watch?: boolean;
  githubToken?: string;
  owner?: string;
  repo?: string;
  branch?: string;
  source?: string;
  file?: string;
  files?: string[];
  query?: string;
  tags?: string[];
  tag?: string;
  [key: string]: any;
}

class ContextFileService {
  private sources: Map<string, ContextSource> = new Map();
  private octokit?: Octokit;
  private fileCache: Map<string, string[]> = new Map();
  private metadataCache: Map<string, ContextFileMetadata> = new Map();
  private watchers: Map<string, chokidar.FSWatcher> = new Map();
  private tagIndex: Map<string, Set<string>> = new Map(); // tag -> Set of file URIs

  async addSource(
    name: string,
    type: "github" | "local",
    sourcePath: string,
    options?: {
      githubToken?: string;
      owner?: string;
      repo?: string;
      branch?: string;
      watch?: boolean;
    }
  ): Promise<void> {
    const source: ContextSource = {
      type,
      path: sourcePath,
      ...options,
      watching: options?.watch || false,
    };

    if (type === "github" && options?.githubToken) {
      this.octokit = new Octokit({ auth: options.githubToken });
    }

    this.sources.set(name, source);
    
    // Invalidate cache for this source
    this.fileCache.delete(name);
    
    // Set up file watching for local sources
    if (type === "local" && options?.watch) {
      await this.setupFileWatcher(name, sourcePath);
    }

    // Initial file list and metadata extraction
    await this.refreshSource(name);
  }

  private async setupFileWatcher(sourceName: string, sourcePath: string): Promise<void> {
    // Stop existing watcher if any
    this.watchers.get(sourceName)?.close();

    const watcher = chokidar.watch(sourcePath, {
      ignored: /(^|[\/\\])\../, // ignore dotfiles
      persistent: true,
      ignoreInitial: true,
      depth: 10,
    });

    watcher
      .on("add", async (filePath: string) => {
        if (this.isContextFile(filePath)) {
          console.error(`File added: ${filePath}`);
          await this.refreshSource(sourceName);
        }
      })
      .on("change", async (filePath: string) => {
        if (this.isContextFile(filePath)) {
          console.error(`File changed: ${filePath}`);
          await this.refreshSource(sourceName);
        }
      })
      .on("unlink", async (filePath: string) => {
        if (this.isContextFile(filePath)) {
          console.error(`File removed: ${filePath}`);
          await this.refreshSource(sourceName);
        }
      });

    this.watchers.set(sourceName, watcher);
  }

  private isContextFile(filePath: string): boolean {
    return (
      filePath.endsWith(".md") ||
      filePath.endsWith(".txt") ||
      filePath.endsWith(".context") ||
      filePath.endsWith(".mdx")
    );
  }

  async stopWatching(sourceName: string): Promise<void> {
    const watcher = this.watchers.get(sourceName);
    if (watcher) {
      await watcher.close();
      this.watchers.delete(sourceName);
      const source = this.sources.get(sourceName);
      if (source) {
        source.watching = false;
      }
    }
  }

  private async refreshSource(sourceName: string): Promise<void> {
    // Clear old metadata for this source
    for (const [key] of this.metadataCache) {
      if (key.startsWith(`${sourceName}/`)) {
        this.metadataCache.delete(key);
      }
    }

    // Refresh file list
    const files = await this.listFiles(sourceName);
    
    // Extract metadata from all files
    for (const file of files) {
      try {
        const content = await this.readFile(sourceName, file);
        const metadata = this.extractMetadata(content);
        const uri = `context://${sourceName}/${file}`;
        this.metadataCache.set(uri, metadata);
        
        // Update tag index
        for (const tag of metadata.tags) {
          if (!this.tagIndex.has(tag)) {
            this.tagIndex.set(tag, new Set());
          }
          this.tagIndex.get(tag)!.add(uri);
        }
      } catch (error) {
        console.error(`Error extracting metadata from ${file}:`, error);
      }
    }
  }

  private extractMetadata(content: string): ContextFileMetadata {
    const metadata: ContextFileMetadata = { tags: [] };
    
    // Extract YAML frontmatter
    const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---/);
    if (frontmatterMatch) {
      const frontmatter = frontmatterMatch[1];
      
      // Extract tags
      const tagsMatch = frontmatter.match(/tags:\s*\[(.*?)\]/);
      if (tagsMatch) {
        metadata.tags = tagsMatch[1]
          .split(",")
          .map((t) => t.trim().replace(/['"]/g, ""))
          .filter(Boolean);
      } else {
        // Try array format
        const tagsArrayMatch = frontmatter.match(/tags:\s*\n((?:\s*-\s*.+\n?)+)/);
        if (tagsArrayMatch) {
          metadata.tags = tagsArrayMatch[1]
            .split("\n")
            .map((line) => line.trim().replace(/^-\s*/, "").replace(/['"]/g, ""))
            .filter(Boolean);
        }
      }
      
      // Extract title
      const titleMatch = frontmatter.match(/title:\s*(.+)/);
      if (titleMatch) {
        metadata.title = titleMatch[1].trim().replace(/['"]/g, "");
      }
      
      // Extract description
      const descMatch = frontmatter.match(/description:\s*(.+)/);
      if (descMatch) {
        metadata.description = descMatch[1].trim().replace(/['"]/g, "");
      }
    }
    
    // Also look for inline tags in content
    const inlineTagMatches = content.matchAll(/#(\w+)/g);
    for (const match of inlineTagMatches) {
      if (!metadata.tags.includes(match[1])) {
        metadata.tags.push(match[1]);
      }
    }
    
    return metadata;
  }

  async searchFiles(query: string, options?: {
    tags?: string[];
    sourceName?: string;
  }): Promise<Array<{ uri: string; score: number; snippet: string }>> {
    const results: Array<{ uri: string; score: number; snippet: string; content: string }> = [];
    const lowerQuery = query.toLowerCase();
    
    // Determine which sources to search
    const sourcesToSearch = options?.sourceName 
      ? [options.sourceName]
      : this.listSources();

    for (const sourceName of sourcesToSearch) {
      const files = await this.listFiles(sourceName);
      
      for (const file of files) {
        const uri = `context://${sourceName}/${file}`;
        
        // Filter by tags if specified
        if (options?.tags && options.tags.length > 0) {
          const metadata = this.metadataCache.get(uri);
          if (!metadata || !options.tags.some(tag => metadata.tags.includes(tag))) {
            continue;
          }
        }
        
        try {
          const content = await this.readFile(sourceName, file);
          const lowerContent = content.toLowerCase();
          
          // Calculate relevance score
          let score = 0;
          const queryWords = lowerQuery.split(/\s+/);
          
          for (const word of queryWords) {
            const matches = (lowerContent.match(new RegExp(word, "g")) || []).length;
            score += matches;
          }
          
          if (score > 0) {
            // Extract snippet around first match
            const firstMatchIndex = lowerContent.indexOf(queryWords[0]);
            const snippetStart = Math.max(0, firstMatchIndex - 50);
            const snippetEnd = Math.min(content.length, firstMatchIndex + 150);
            const snippet = content.substring(snippetStart, snippetEnd).trim();
            
            results.push({ uri, score, snippet, content });
          }
        } catch (error) {
          console.error(`Error searching file ${file}:`, error);
        }
      }
    }
    
    // Sort by relevance score (descending)
    results.sort((a, b) => b.score - a.score);
    
    // Return without full content
    return results.map(({ uri, score, snippet }) => ({ uri, score, snippet }));
  }

  async getFilesByTag(tag: string): Promise<string[]> {
    return Array.from(this.tagIndex.get(tag) || []);
  }

  async getAllTags(): Promise<string[]> {
    return Array.from(this.tagIndex.keys()).sort();
  }

  async listFiles(sourceName: string, forceRefresh = false): Promise<string[]> {
    // Check cache first
    if (!forceRefresh && this.fileCache.has(sourceName)) {
      return this.fileCache.get(sourceName)!;
    }

    const source = this.sources.get(sourceName);
    if (!source) {
      throw new Error(`Source '${sourceName}' not found`);
    }

    let files: string[];
    if (source.type === "local") {
      files = await this.listLocalFiles(source.path);
    } else {
      files = await this.listGithubFiles(source);
    }

    // Cache the results
    this.fileCache.set(sourceName, files);
    return files;
  }

  private async listLocalFiles(dirPath: string): Promise<string[]> {
    const files: string[] = [];

    async function traverse(currentPath: string, basePath: string): Promise<void> {
      try {
        const entries = await fs.readdir(currentPath, { withFileTypes: true });

        for (const entry of entries) {
          const fullPath = path.join(currentPath, entry.name);
          const relativePath = path.relative(basePath, fullPath);

          if (entry.isDirectory()) {
            // Skip node_modules, .git, and other common directories
            if (!["node_modules", ".git", ".next", "dist", "build"].includes(entry.name)) {
              await traverse(fullPath, basePath);
            }
          } else if (
            entry.isFile() &&
            (entry.name.endsWith(".md") ||
              entry.name.endsWith(".txt") ||
              entry.name.endsWith(".context") ||
              entry.name.endsWith(".mdx"))
          ) {
            files.push(relativePath);
          }
        }
      } catch (error) {
        console.error(`Error reading directory ${currentPath}:`, error);
      }
    }

    await traverse(dirPath, dirPath);
    return files.sort();
  }

  private async listGithubFiles(source: ContextSource): Promise<string[]> {
    if (!this.octokit || !source.owner || !source.repo) {
      throw new Error("GitHub configuration incomplete");
    }

    const files: string[] = [];
    const branch = source.branch || "main";
    const octokit = this.octokit;

    async function traverse(
      owner: string,
      repo: string,
      path: string
    ): Promise<void> {
      const { data } = await octokit.repos.getContent({
        owner,
        repo,
        path,
        ref: branch,
      });

      const items = Array.isArray(data) ? data : [data];

      for (const item of items) {
        if (item.type === "file") {
          if (
            item.name.endsWith(".md") ||
            item.name.endsWith(".txt") ||
            item.name.endsWith(".context") ||
            item.name.endsWith(".mdx")
          ) {
            files.push(item.path);
          }
        } else if (item.type === "dir") {
          await traverse(owner, repo, item.path);
        }
      }
    }

    await traverse(source.owner, source.repo, source.path);
    return files.sort();
  }

  async readFile(sourceName: string, filePath: string): Promise<string> {
    const source = this.sources.get(sourceName);
    if (!source) {
      throw new Error(`Source '${sourceName}' not found`);
    }

    if (source.type === "local") {
      return this.readLocalFile(source.path, filePath);
    } else {
      return this.readGithubFile(source, filePath);
    }
  }

  private async readLocalFile(
    basePath: string,
    filePath: string
  ): Promise<string> {
    const fullPath = path.join(basePath, filePath);
    return await fs.readFile(fullPath, "utf-8");
  }

  private async readGithubFile(
    source: ContextSource,
    filePath: string
  ): Promise<string> {
    if (!this.octokit || !source.owner || !source.repo) {
      throw new Error("GitHub configuration incomplete");
    }

    const { data } = await this.octokit.repos.getContent({
      owner: source.owner,
      repo: source.repo,
      path: path.join(source.path, filePath),
      ref: source.branch || "main",
    });

    if (Array.isArray(data) || data.type !== "file") {
      throw new Error("Not a file");
    }

    return Buffer.from(data.content, "base64").toString("utf-8");
  }

  async readMultipleFiles(
    sourceName: string,
    filePaths: string[]
  ): Promise<{ [key: string]: string }> {
    const contents: { [key: string]: string } = {};

    for (const filePath of filePaths) {
      try {
        contents[filePath] = await this.readFile(sourceName, filePath);
      } catch (error) {
        contents[filePath] = `Error reading file: ${error instanceof Error ? error.message : String(error)}`;
      }
    }

    return contents;
  }

  listSources(): string[] {
    return Array.from(this.sources.keys());
  }

  getMetadata(uri: string): ContextFileMetadata | undefined {
    return this.metadataCache.get(uri);
  }
}

// Initialize service
const service = new ContextFileService();
const server = new Server(
  {
    name: "context-file-service",
    version: "2.0.0",
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

// Define available tools
const tools: Tool[] = [
  {
    name: "add_source",
    description:
      "Add a context file source (local directory or GitHub repository)",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Name to identify this source",
        },
        type: {
          type: "string",
          enum: ["local", "github"],
          description: "Type of source: local directory or GitHub repository",
        },
        path: {
          type: "string",
          description:
            "Path to context files (local directory path or GitHub repo path)",
        },
        watch: {
          type: "boolean",
          description: "Enable file watching for automatic updates (local sources only)",
        },
        githubToken: {
          type: "string",
          description: "GitHub personal access token (required for GitHub)",
        },
        owner: {
          type: "string",
          description: "GitHub repository owner (required for GitHub)",
        },
        repo: {
          type: "string",
          description: "GitHub repository name (required for GitHub)",
        },
        branch: {
          type: "string",
          description: "GitHub branch name (defaults to 'main')",
        },
      },
      required: ["name", "type", "path"],
    },
  },
  {
    name: "list_sources",
    description: "List all configured context file sources",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "list_files",
    description: "List all context files available in a source",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description: "Name of the source to list files from",
        },
      },
      required: ["source"],
    },
  },
  {
    name: "read_context_file",
    description: "Read the contents of a specific context file",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description: "Name of the source",
        },
        file: {
          type: "string",
          description: "Path to the file within the source",
        },
      },
      required: ["source", "file"],
    },
  },
  {
    name: "read_multiple_context_files",
    description: "Read multiple context files at once",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description: "Name of the source",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Array of file paths to read",
        },
      },
      required: ["source", "files"],
    },
  },
  {
    name: "search_context_files",
    description: "Search across context files with optional tag filtering",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query string",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Filter by tags (optional)",
        },
        source: {
          type: "string",
          description: "Limit search to specific source (optional)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "list_tags",
    description: "List all available tags across context files",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_files_by_tag",
    description: "Get all context files with a specific tag",
    inputSchema: {
      type: "object",
      properties: {
        tag: {
          type: "string",
          description: "Tag to search for",
        },
      },
      required: ["tag"],
    },
  },
  {
    name: "get_file_metadata",
    description: "Get metadata (tags, title, description) for a context file",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description: "Name of the source",
        },
        file: {
          type: "string",
          description: "Path to the file",
        },
      },
      required: ["source", "file"],
    },
  },
  {
    name: "refresh_file_list",
    description: "Refresh the cached list of files for a source",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description: "Name of the source to refresh",
        },
      },
      required: ["source"],
    },
  },
  {
    name: "stop_watching",
    description: "Stop watching a source for file changes",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description: "Name of the source to stop watching",
        },
      },
      required: ["source"],
    },
  },
];

// Handle tool listing
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools,
}));

// Handle resource listing
server.setRequestHandler(ListResourcesRequestSchema, async () => {
  const resources = [];
  
  for (const sourceName of service.listSources()) {
    try {
      const files = await service.listFiles(sourceName);
      for (const file of files) {
        const uri = `context://${sourceName}/${file}`;
        const metadata = service.getMetadata(uri);
        
        resources.push({
          uri,
          name: `${sourceName}: ${file}`,
          description: metadata?.description || `Context file from ${sourceName}`,
          mimeType: "text/plain",
          metadata: {
            tags: metadata?.tags || [],
            title: metadata?.title,
          },
        });
      }
    } catch (error) {
      console.error(`Error listing files for ${sourceName}:`, error);
    }
  }

  return { resources };
});

// Handle resource reading
server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const uri = request.params.uri;
  
  // Parse URI: context://source/path/to/file
  const match = uri.match(/^context:\/\/([^/]+)\/(.+)$/);
  if (!match) {
    throw new Error(`Invalid URI format: ${uri}`);
  }

  const [, sourceName, filePath] = match;
  
  try {
    const content = await service.readFile(sourceName, filePath);
    return {
      contents: [
        {
          uri,
          mimeType: "text/plain",
          text: content,
        },
      ],
    };
  } catch (error) {
    throw new Error(
      `Failed to read resource: ${error instanceof Error ? error.message : String(error)}`
    );
  }
});

// Handle tool execution
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    const { name, arguments: args } = request.params;
    const typedArgs = args as ToolArguments;

    switch (name) {
      case "add_source": {
        await service.addSource(
          typedArgs.name as string,
          typedArgs.type as "github" | "local",
          typedArgs.path as string,
          {
            githubToken: typedArgs.githubToken,
            owner: typedArgs.owner,
            repo: typedArgs.repo,
            branch: typedArgs.branch,
            watch: typedArgs.watch,
          }
        );
        const watchMsg = typedArgs.watch ? " (file watching enabled)" : "";
        return {
          content: [
            {
              type: "text",
              text: `Source '${typedArgs.name}' added successfully${watchMsg}. Use list_files to see available context files.`,
            },
          ],
        };
      }

      case "list_sources": {
        const sources = service.listSources();
        return {
          content: [
            {
              type: "text",
              text: sources.length > 0 
                ? `Available sources:\n${sources.map(s => `- ${s}`).join('\n')}`
                : "No sources configured. Use add_source to add a source.",
            },
          ],
        };
      }

      case "list_files": {
        const files = await service.listFiles(typedArgs.source as string);
        return {
          content: [
            {
              type: "text",
              text: files.length > 0
                ? `Context files in '${typedArgs.source}':\n${files.map(f => `- ${f}`).join('\n')}`
                : `No context files found in '${typedArgs.source}'`,
            },
          ],
        };
      }

      case "read_context_file": {
        const content = await service.readFile(
          typedArgs.source as string,
          typedArgs.file as string
        );
        return {
          content: [
            {
              type: "text",
              text: `Content of ${typedArgs.file}:\n\n${content}`,
            },
          ],
        };
      }

      case "read_multiple_context_files": {
        const contents = await service.readMultipleFiles(
          typedArgs.source as string,
          typedArgs.files as string[]
        );
        
        const formattedContent = Object.entries(contents)
          .map(([file, content]) => `=== ${file} ===\n${content}`)
          .join('\n\n');
        
        return {
          content: [
            {
              type: "text",
              text: formattedContent,
            },
          ],
        };
      }

      case "search_context_files": {
        const results = await service.searchFiles(typedArgs.query as string, {
          tags: typedArgs.tags,
          sourceName: typedArgs.source,
        });
        
        if (results.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `No results found for query: "${typedArgs.query}"`,
              },
            ],
          };
        }
        
        const formatted = results
          .slice(0, 10) // Limit to top 10 results
          .map((r, i) => `${i + 1}. ${r.uri} (score: ${r.score})\n   ${r.snippet}...`)
          .join('\n\n');
        
        return {
          content: [
            {
              type: "text",
              text: `Found ${results.length} results:\n\n${formatted}`,
            },
          ],
        };
      }

      case "list_tags": {
        const tags = await service.getAllTags();
        return {
          content: [
            {
              type: "text",
              text: tags.length > 0
                ? `Available tags:\n${tags.map(t => `- ${t}`).join('\n')}`
                : "No tags found in context files.",
            },
          ],
        };
      }

      case "get_files_by_tag": {
        const files = await service.getFilesByTag(typedArgs.tag as string);
        return {
          content: [
            {
              type: "text",
              text: files.length > 0
                ? `Files with tag '${typedArgs.tag}':\n${files.map(f => `- ${f}`).join('\n')}`
                : `No files found with tag '${typedArgs.tag}'`,
            },
          ],
        };
      }

      case "get_file_metadata": {
        const uri = `context://${typedArgs.source}/${typedArgs.file}`;
        const metadata = service.getMetadata(uri);
        
        if (!metadata) {
          return {
            content: [
              {
                type: "text",
                text: `No metadata found for ${typedArgs.file}`,
              },
            ],
          };
        }
        
        return {
          content: [
            {
              type: "text",
              text: `Metadata for ${typedArgs.file}:\n` +
                `Title: ${metadata.title || 'N/A'}\n` +
                `Description: ${metadata.description || 'N/A'}\n` +
                `Tags: ${metadata.tags.length > 0 ? metadata.tags.join(', ') : 'None'}`,
            },
          ],
        };
      }

      case "refresh_file_list": {
        const files = await service.listFiles(typedArgs.source as string, true);
        return {
          content: [
            {
              type: "text",
              text: `Refreshed file list for '${typedArgs.source}'. Found ${files.length} files.`,
            },
          ],
        };
      }

      case "stop_watching": {
        await service.stopWatching(typedArgs.source as string);
        return {
          content: [
            {
              type: "text",
              text: `Stopped watching source '${typedArgs.source}'`,
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    return {
      content: [
        {
          type: "text",
          text: `Error: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
});

// Start server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Context File MCP Service v2.0.0 started");
  console.error("Features: File watching, Tag indexing, Full-text search");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});