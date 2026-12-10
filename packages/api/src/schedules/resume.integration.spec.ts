import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import type { SchedulesServiceDeps } from './service';
import { createSchedulesService } from './service';

/**
 * A project deletion landing between a paused run's policy check and its resume claim.
 * The claim deliberately does not re-check project policy, and the resume's post-claim
 * project fence (`rejectChangedResumeProjectContext`) stops and settles the run. That
 * hand-off holds only while deleting a project leaves the schedule row, its revision and
 * the occurrence's paused row untouched, so this runs the real persistence methods.
 */
describe('project deletion between the resume policy check and claim', () => {
  let mongo: MongoMemoryServer;
  let database: mongoose.Mongoose;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    database = new mongoose.Mongoose();
    await database.connect(mongo.getUri());
    createModels(database);
  });

  afterAll(async () => {
    await database.disconnect();
    await mongo.stop();
  });

  it('claims the resume, leaving the policy refusal to the post-claim fence', async () => {
    const methods = createMethods(database);
    const principal = new database.Types.ObjectId();
    const owner = principal.toString();
    const scheduledFor = new Date('2026-10-04T00:00:00Z');
    const project = await methods.createChatProject(owner, { name: 'Reports' });
    const projectId = String(project._id);
    const schedule = await methods.createSchedule({
      id: 'paused',
      user: principal,
      agent_id: 'root',
      name: 'Report',
      prompt: 'Report',
      cadence: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'UTC',
      target: 'new',
      enabled: true,
      configRevision: 2,
      chatProjectId: projectId,
    });
    await methods.reserveStartedRun({
      scheduleId: schedule.id,
      user: principal,
      scheduledFor,
      conversationId: 'conversation',
      capacitySlot: 0,
      chatProjectId: projectId,
    });
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'conversation',
      autoDisableAfterFailures: 5,
    });

    const service = createSchedulesService({
      methods: {
        ...methods,
        getRoleByName: async () => ({ permissions: { SCHEDULES: { USE: true } } }),
      } as unknown as SchedulesServiceDeps['methods'],
      getAppConfig: (async () => ({
        interfaceConfig: { schedules: { use: true, fireConcurrency: 1 } },
      })) as unknown as SchedulesServiceDeps['getAppConfig'],
      findUserById: (async () => ({
        _id: principal,
        role: 'USER',
      })) as SchedulesServiceDeps['findUserById'],
      findBalance: async () => null,
      upsertBalance: async () => null,
      initializeNullBalance: async () => null,
      preflightMCP: async () => [],
      resolveAgentFireAccess: async () => 'ok',
      getChatProject: (user, id) => methods.getChatProject(user, id),
      isUserDeleting: async () => false,
      enqueueAgentTrigger: async () => undefined,
      getTriggerDelivery: async () => null,
    });
    const policy = { automatic: true, policy: true, scheduledFor };
    const options = { expectedConfigRevision: 2, automatic: true };

    await expect(service.isScheduleLive(schedule.id, 2, policy)).resolves.toBe(true);
    await expect(methods.deleteChatProject(owner, projectId)).resolves.toMatchObject({
      deletedCount: 1,
    });

    const claim = await service.claimScheduleResume(schedule.id, scheduledFor, options);
    expect(claim).toEqual({
      capacitySlot: 0,
      claimToken: expect.any(String),
      leaseBy: expect.any(String),
    });
    if ('conflict' in claim) {
      return;
    }
    await expect(
      service.finalizeScheduleResumeClaim(schedule.id, claim.claimToken, claim.leaseBy, options),
    ).resolves.toBe(true);
    await expect(methods.getScheduleById(schedule.id)).resolves.toMatchObject({
      enabled: true,
      configRevision: 2,
    });
    await expect(methods.getScheduleRunProject(schedule.id, scheduledFor)).resolves.toEqual({
      recorded: true,
      chatProjectId: projectId,
    });
    await expect(service.isScheduleLive(schedule.id, 2, policy)).resolves.toBe(false);
  });
});
