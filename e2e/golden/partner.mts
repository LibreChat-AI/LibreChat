import { once } from 'node:events';
import { createServer } from 'node:http';
import express from 'express';
import { TaskState } from '@a2a-js/sdk';
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore } from '@a2a-js/sdk/server';
import { agentCardHandler, jsonRpcHandler, UserBuilder } from '@a2a-js/sdk/server/express';
import type { Part } from '@a2a-js/sdk';
import type { AddressInfo } from 'node:net';

const said = (value: string): Part => ({
  content: { $case: 'text', value },
  metadata: undefined,
  mediaType: 'text/plain',
  filename: '',
});

/** An agent on another system, reached over A2A, that answers everything the same. */
export class Partner {
  private readonly server = createServer();

  /** Returns the address of its card. */
  async start(): Promise<string> {
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    const origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    const card = {
      name: 'Partner',
      description: 'Answers',
      version: '1',
      provider: undefined,
      supportedInterfaces: [
        { url: `${origin}/rpc`, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' },
      ],
      capabilities: { streaming: true, extensions: [] },
      securitySchemes: {},
      securityRequirements: [],
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [],
      signatures: [],
    };
    const requestHandler = new DefaultRequestHandler(card, new InMemoryTaskStore(), {
      async execute({ taskId, contextId, userMessage }, bus) {
        const status = (state: TaskState) => ({ state, message: undefined, timestamp: '' });
        const about = { taskId, contextId, metadata: undefined };
        const working = status(TaskState.TASK_STATE_WORKING);
        const task = { id: taskId, contextId, artifacts: [], history: [userMessage] };
        bus.publish(AgentEvent.task({ ...task, status: working, metadata: undefined }));
        const artifact = { name: '', artifactId: 'answer', description: '', extensions: [] };
        bus.publish(
          AgentEvent.artifactUpdate({
            ...about,
            append: false,
            lastChunk: true,
            artifact: { ...artifact, parts: [said('From the partner')], metadata: undefined },
          }),
        );
        const completed = status(TaskState.TASK_STATE_COMPLETED);
        bus.publish(AgentEvent.statusUpdate({ ...about, status: completed }));
        bus.finished();
      },
      async cancelTask() {},
    });
    const app = express().use(express.json({ type: () => true }));
    app.use('/card.json', agentCardHandler({ agentCardProvider: requestHandler }));
    const userBuilder = UserBuilder.noAuthentication;
    app.use('/rpc', jsonRpcHandler({ requestHandler, userBuilder }));
    this.server.on('request', app);
    return `${origin}/card.json`;
  }

  async stop(): Promise<void> {
    if (!this.server.listening) return;
    this.server.close();
    this.server.closeAllConnections();
  }
}
