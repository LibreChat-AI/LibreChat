import { nanoid } from 'nanoid';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  Tools,
  Constants,
  FileContext,
  ContentTypes,
  EModelEndpoint,
  getResponseSender,
} from 'librechat-data-provider';
import type { SchemaWithMeiliMethods } from '~/models/plugins/mongoMeili';
import type * as t from '~/types';
import {
  createShareMethods,
  anonymizeSharedContent,
  type ShareMethods,
  type ChooseSharedArtifacts,
  type SharedLinkContentSnapshot,
} from './share';
import shareSchema, { CLAIM_INDEX, CLAIM_INDEX_OPTIONS } from '~/schema/share';
import { MEILI_SEARCH_LIMIT } from '~/common/search';
import logger from '~/config/winston';

const NO_PARENT: string = Constants.NO_PARENT;

describe('Share Methods', () => {
  let mongoServer: MongoMemoryServer;
  let shareMethods: ShareMethods;
  let SharedLink: mongoose.Model<t.ISharedLink>;
  let Message: mongoose.Model<t.IMessage>;
  let Conversation: SchemaWithMeiliMethods;
  let File: mongoose.Model<t.IMongoFile>;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    const mongoUri = mongoServer.getUri();
    await mongoose.connect(mongoUri);

    // Create schemas
    const sharedLinkSchema = new mongoose.Schema<t.ISharedLink>(
      {
        conversationId: { type: String, required: true },
        title: { type: String, index: true },
        spec: { type: String, select: false },
        user: { type: String, index: true },
        messages: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Message' }],
        shareId: { type: String, index: true },
        targetMessageId: { type: String, required: false, index: true },
        expiredAt: { type: Date },
        snapshotFiles: { type: Boolean },
        fileSnapshots: { type: [mongoose.Schema.Types.Mixed], default: undefined },
        artifacts: shareSchema.obj.artifacts,
        claim: { type: String, select: false },
      },
      { timestamps: true },
    );

    const fileSchema = new mongoose.Schema(
      {
        user: { type: String, required: true },
        file_id: { type: String, required: true, index: true },
        filename: { type: String, required: true },
        filepath: { type: String, required: true },
        storageKey: String,
        type: String,
        bytes: Number,
        source: String,
        width: Number,
        height: Number,
        text: String,
        textFormat: { type: String, enum: ['html', 'text'] },
        status: { type: String, enum: ['pending', 'ready', 'failed'] },
        previewError: String,
        llmDeliveryPath: { type: String, enum: ['provider', 'text', 'none'] },
        metadata: mongoose.Schema.Types.Mixed,
        tenantId: String,
      },
      { timestamps: true },
    );

    const messageSchema = new mongoose.Schema<t.IMessage>(
      {
        messageId: { type: String, required: true },
        conversationId: { type: String, required: true },
        user: { type: String, required: true },
        text: String,
        privateTextTokens: { type: [String], select: false, default: undefined },
        providerBlock: { type: String, select: false },
        contextUpdates: { type: [mongoose.Schema.Types.Mixed], select: false, default: undefined },
        contextAnchor: { type: [mongoose.Schema.Types.Mixed], select: false, default: undefined },
        isCreatedByUser: Boolean,
        isUserSubmitted: Boolean,
        trigger: { type: mongoose.Schema.Types.Mixed, select: false, default: undefined },
        userSubmittedPaths: {
          type: [String],
          default: undefined,
        },
        userSubmittedMessageFieldPaths: {
          type: [mongoose.Schema.Types.Mixed],
          default: undefined,
        },
        model: String,
        sender: String,
        iconURL: String,
        endpoint: String,
        conversationSignature: String,
        clientId: String,
        plugin: mongoose.Schema.Types.Mixed,
        metadata: mongoose.Schema.Types.Mixed,
        feedback: mongoose.Schema.Types.Mixed,
        manualSkills: [String],
        alwaysAppliedSkills: [String],
        quotes: [String],
        parentMessageId: String,
        attachments: [mongoose.Schema.Types.Mixed],
        files: [mongoose.Schema.Types.Mixed],
        content: [mongoose.Schema.Types.Mixed],
        providerItems: { type: mongoose.Schema.Types.Mixed, select: false },
      },
      { timestamps: true },
    );

    const conversationSchema = new mongoose.Schema<t.IConversation>(
      {
        conversationId: { type: String, required: true },
        title: String,
        spec: String,
        user: String,
        endpoint: String,
        endpointType: String,
        modelLabel: String,
        chatGptLabel: String,
      },
      { timestamps: true },
    );

    // Register models
    SharedLink =
      mongoose.models.SharedLink || mongoose.model<t.ISharedLink>('SharedLink', sharedLinkSchema);
    Message = mongoose.models.Message || mongoose.model<t.IMessage>('Message', messageSchema);
    Conversation = (mongoose.models.Conversation ||
      mongoose.model<t.IConversation>(
        'Conversation',
        conversationSchema,
      )) as SchemaWithMeiliMethods;
    File = mongoose.models.File || mongoose.model<t.IMongoFile>('File', fileSchema);

    // Create share methods
    shareMethods = createShareMethods(mongoose);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(async () => {
    await SharedLink.deleteMany({});
    await Message.deleteMany({});
    await Conversation.deleteMany({});
    await File.deleteMany({});
  });

  describe('createSharedLink', () => {
    test('should create a new shared link', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;

      // Create test conversation
      await Conversation.create({
        conversationId,
        title: 'Test Conversation',
        user: userId,
      });

      // Create test messages
      await Message.create([
        {
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId,
          text: 'Hello',
          isCreatedByUser: true,
        },
        {
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId,
          text: 'World',
          isCreatedByUser: false,
          model: 'gpt-4',
        },
      ]);

      const result = await shareMethods.createSharedLink(userId, conversationId);

      expect(result).toBeDefined();
      expect(result._id).toBeDefined();
      expect(result.shareId).toBeDefined();
      expect(result.conversationId).toBe(conversationId);

      // Verify the share was created in the database
      const savedShare = await SharedLink.findOne({ shareId: result.shareId });
      expect(savedShare).toBeDefined();
      expect(savedShare?.user).toBe(userId);
      expect(savedShare?.title).toBe('Test Conversation');
      expect(savedShare?.messages).toHaveLength(2);
    });

    test('should throw error if share already exists', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;

      await Conversation.create({
        conversationId,
        title: 'Test Conversation',
        user: userId,
      });

      // Create messages so we can create a share
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Test message',
        isCreatedByUser: true,
      });

      // Create first share
      await shareMethods.createSharedLink(userId, conversationId);

      // Try to create duplicate
      await expect(shareMethods.createSharedLink(userId, conversationId)).rejects.toThrow(
        'Share already exists',
      );
    });

    test('should leave a single active share when creates race the existence check', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;

      await Conversation.create({ conversationId, user: userId, title: 'Racing Conversation' });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Test message',
        isCreatedByUser: true,
      });

      const results = await Promise.allSettled([
        shareMethods.createSharedLink(userId, conversationId),
        shareMethods.createSharedLink(userId, conversationId),
        shareMethods.createSharedLink(userId, conversationId),
      ]);

      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      expect(fulfilled).toHaveLength(1);
      for (const result of results) {
        if (result.status === 'rejected') {
          expect(result.reason).toMatchObject({ code: 'SHARE_EXISTS' });
        }
      }

      const surviving = await SharedLink.find({ conversationId, user: userId }).lean();
      expect(surviving).toHaveLength(1);
      const winner = fulfilled[0] as PromiseFulfilledResult<t.CreateShareResult>;
      expect(surviving[0].shareId).toBe(winner.value.shareId);
    });

    describe('creates that overlap', () => {
      afterEach(() => {
        jest.restoreAllMocks();
      });

      /** A conversation with one message, ready to share; returns the message id. */
      const seedConversation = async (userId: string, conversationId: string) => {
        const messageId = `msg_${nanoid()}`;
        await Conversation.create({ conversationId, user: userId, title: 'Racing Conversation' });
        await Message.create({
          messageId,
          conversationId,
          user: userId,
          text: 'Test message',
          isCreatedByUser: true,
        });
        return messageId;
      };

      /**
       * Holds the next shared-link insert after its create stamped `_id` and `createdAt`, so
       * another create can run to completion before the held insert lands.
       */
      const holdNextInsert = () => {
        const insertOne = SharedLink.collection.insertOne.bind(SharedLink.collection);
        let release!: () => void;
        let reach!: () => void;
        let land!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const reached = new Promise<void>((resolve) => {
          reach = resolve;
        });
        const landed = new Promise<void>((resolve) => {
          land = resolve;
        });
        jest.spyOn(SharedLink.collection, 'insertOne').mockImplementationOnce(async (...args) => {
          reach();
          await held;
          const result = await insertOne(...args);
          land();
          return result;
        });
        return { reached, release, landed };
      };

      /**
       * Holds every rival check, the re-read a create makes after its insert, until released, and
       * reports the first two arrivals.
       */
      const holdRivalChecks = () => {
        const findOne = SharedLink.collection.findOne.bind(SharedLink.collection);
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const arrivals: (() => void)[] = [];
        const arrived = [0, 1].map(
          () => new Promise<void>((resolve) => arrivals.push(() => resolve())),
        );
        jest.spyOn(SharedLink.collection, 'findOne').mockImplementation(async (...args) => {
          const [filter] = args;
          if (filter != null && '_id' in filter) {
            arrivals.shift()?.();
            await held;
          }
          return findOne(...args);
        });
        return { arrived, release };
      };

      const settle = async (promise: Promise<t.CreateShareResult>) =>
        (await Promise.allSettled([promise]))[0];

      /** One create won, every other one was told the share exists, and only its share is left. */
      const expectOneShare = async (
        results: PromiseSettledResult<t.CreateShareResult>[],
        userId: string,
        conversationId: string,
      ) => {
        const fulfilled = results.filter(
          (result): result is PromiseFulfilledResult<t.CreateShareResult> =>
            result.status === 'fulfilled',
        );
        expect(fulfilled).toHaveLength(1);
        for (const result of results) {
          if (result.status === 'rejected') {
            expect(result.reason).toMatchObject({ code: 'SHARE_EXISTS' });
          }
        }
        const surviving = await SharedLink.find({ conversationId, user: userId }).lean();
        expect(surviving.map((share) => share.shareId)).toEqual([fulfilled[0].value.shareId]);
      };

      test('keep one share when an earlier-stamped insert lands after a later create finished', async () => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        await seedConversation(userId, conversationId);
        const { reached, release } = holdNextInsert();

        const earlier = settle(shareMethods.createSharedLink(userId, conversationId));
        await reached;
        const later = await settle(shareMethods.createSharedLink(userId, conversationId));
        release();

        expect(later.status).toBe('fulfilled');
        await expectOneShare([await earlier, later], userId, conversationId);
      });

      test('refuse a create whose insert lands while another create for the key decides', async () => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        await seedConversation(userId, conversationId);
        const first = holdNextInsert();
        const second = holdNextInsert();

        const deciding = settle(shareMethods.createSharedLink(userId, conversationId));
        await first.reached;
        const arriving = settle(shareMethods.createSharedLink(userId, conversationId));
        await second.reached;
        const checks = holdRivalChecks();
        first.release();
        await checks.arrived[0];
        second.release();

        expect(await arriving).toMatchObject({
          status: 'rejected',
          reason: { code: 'SHARE_EXISTS' },
        });
        checks.release();
        await expectOneShare([await deciding, await arriving], userId, conversationId);
      });

      test('leave the next create free after one fails before its insert lands', async () => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        await seedConversation(userId, conversationId);
        jest.spyOn(logger, 'error').mockImplementation(() => logger);
        jest
          .spyOn(SharedLink.collection, 'insertOne')
          .mockRejectedValueOnce(new Error('insert failed'));

        await expect(shareMethods.createSharedLink(userId, conversationId)).rejects.toMatchObject({
          code: 'SHARE_CREATE_ERROR',
        });
        expect(await SharedLink.countDocuments({ conversationId, user: userId })).toBe(0);

        const result = await shareMethods.createSharedLink(userId, conversationId);
        const surviving = await SharedLink.find({ conversationId, user: userId }).lean();
        expect(surviving.map((share) => share.shareId)).toEqual([result.shareId]);
      });

      test('free a key once the link holding it expired', async () => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        await seedConversation(userId, conversationId);

        const kept = await shareMethods.createSharedLink(userId, conversationId);
        const held = await SharedLink.findOne({ shareId: kept.shareId }).select('+claim').lean();
        expect(held?.claim).toBeDefined();
        await expect(shareMethods.createSharedLink(userId, conversationId)).rejects.toMatchObject({
          code: 'SHARE_EXISTS',
        });

        await SharedLink.updateOne(
          { shareId: kept.shareId },
          { $set: { expiredAt: new Date(Date.now() - 1000) } },
        );
        const result = await shareMethods.createSharedLink(userId, conversationId);
        const active = await SharedLink.find({
          conversationId,
          user: userId,
          expiredAt: { $exists: false },
        }).lean();
        expect(active.map((share) => share.shareId)).toEqual([result.shareId]);
      });

      test('free a message key once the link holding it moved to another message', async () => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        const messageId = await seedConversation(userId, conversationId);
        const laterId = `msg_${nanoid()}`;
        await Message.create({
          messageId: laterId,
          conversationId,
          user: userId,
          text: 'Later message',
          isCreatedByUser: true,
          parentMessageId: messageId,
        });

        const moved = await shareMethods.createSharedLink(userId, conversationId, messageId);
        await shareMethods.updateSharedLink(userId, moved.shareId, laterId);
        const result = await shareMethods.createSharedLink(userId, conversationId, messageId);

        const links = await SharedLink.find({ conversationId, user: userId })
          .select('+claim')
          .lean();
        expect(
          links.map(({ shareId, targetMessageId, claim }) => ({
            shareId,
            targetMessageId,
            claimed: claim != null,
          })),
        ).toEqual(
          expect.arrayContaining([
            { shareId: moved.shareId, targetMessageId: laterId, claimed: false },
            { shareId: result.shareId, targetMessageId: messageId, claimed: true },
          ]),
        );
        expect(links).toHaveLength(2);
      });

      test('keep a link when a later-stamped link made without a claim lands during its create', async () => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        await seedConversation(userId, conversationId);
        const { reached, release } = holdNextInsert();

        const current = settle(shareMethods.createSharedLink(userId, conversationId));
        await reached;
        const previous = await SharedLink.create({
          shareId: `share_${nanoid()}`,
          conversationId,
          user: userId,
          title: 'Created by the previous version',
        });
        release();

        const result = await current;
        expect(result.status).toBe('fulfilled');
        const winner = result.status === 'fulfilled' ? result.value : undefined;
        const kept = await SharedLink.findOne({ shareId: winner?.shareId }).lean();
        expect(kept?.createdAt?.getTime()).toBeLessThanOrEqual(previous.createdAt?.getTime() ?? 0);
        const links = await SharedLink.find({ conversationId, user: userId }).lean();
        expect(links.map((share) => share.shareId).sort()).toEqual(
          [winner?.shareId, previous.shareId].sort(),
        );
      });

      test('refuse a create when an earlier-stamped link made without a claim lands during it', async () => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        await seedConversation(userId, conversationId);
        const { reached, release } = holdNextInsert();

        const current = settle(shareMethods.createSharedLink(userId, conversationId));
        await reached;
        const previous = await SharedLink.create({
          shareId: `share_${nanoid()}`,
          conversationId,
          user: userId,
          title: 'Created by the previous version',
          createdAt: new Date(Date.now() - 60_000),
        });
        release();

        expect(await current).toMatchObject({
          status: 'rejected',
          reason: { code: 'SHARE_EXISTS' },
        });
        const links = await SharedLink.find({ conversationId, user: userId }).lean();
        expect(links.map((share) => share.shareId)).toEqual([previous.shareId]);
      });

      test('build the claim index for a collection that lacks it', async () => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        await seedConversation(userId, conversationId);
        if (await SharedLink.collection.indexExists('user_1_claim_1')) {
          await SharedLink.collection.dropIndex('user_1_claim_1');
        }
        const methods = createShareMethods(mongoose);

        const results = await Promise.allSettled([
          methods.createSharedLink(userId, conversationId),
          methods.createSharedLink(userId, conversationId),
          methods.createSharedLink(userId, conversationId),
        ]);

        await expectOneShare(results, userId, conversationId);
        expect(await SharedLink.collection.indexExists('user_1_claim_1')).toBe(true);
      });

      test('refuse to create a link while the claim index cannot be built', async () => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        await seedConversation(userId, conversationId);
        if (await SharedLink.collection.indexExists('user_1_claim_1')) {
          await SharedLink.collection.dropIndex('user_1_claim_1');
        }
        const failed = jest.spyOn(logger, 'error').mockImplementation(() => logger);
        const build = jest
          .spyOn(SharedLink.collection, 'createIndex')
          .mockRejectedValueOnce(new Error('not authorized to create indexes'));
        const methods = createShareMethods(mongoose);

        try {
          await expect(methods.createSharedLink(userId, conversationId)).rejects.toMatchObject({
            code: 'SHARE_CREATE_ERROR',
          });
          expect(await SharedLink.countDocuments({ conversationId, user: userId })).toBe(0);
          expect(failed).toHaveBeenCalledWith(
            '[createSharedLink] Error creating shared link',
            expect.objectContaining({ error: 'not authorized to create indexes' }),
          );

          const result = await methods.createSharedLink(userId, conversationId);
          expect(build).toHaveBeenCalledTimes(2);
          const surviving = await SharedLink.find({ conversationId, user: userId }).lean();
          expect(surviving.map((share) => share.shareId)).toEqual([result.shareId]);
        } finally {
          jest.restoreAllMocks();
          await SharedLink.collection.createIndex(CLAIM_INDEX, CLAIM_INDEX_OPTIONS);
        }
      });

      test('use a provisioned claim index when the application cannot create indexes', async () => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        await seedConversation(userId, conversationId);
        await SharedLink.collection.createIndex(CLAIM_INDEX, CLAIM_INDEX_OPTIONS);
        jest.spyOn(SharedLink.collection, 'createIndex').mockRejectedValue(
          new mongoose.mongo.MongoServerError({
            code: 13,
            errmsg: 'not authorized to create indexes',
          }),
        );
        const methods = createShareMethods(mongoose);

        const results = await Promise.allSettled([
          methods.createSharedLink(userId, conversationId),
          methods.createSharedLink(userId, conversationId),
        ]);

        expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
        await expectOneShare(results, userId, conversationId);
      });

      test('refuse a whole-conversation share when a message share lands during its insert', async () => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        const messageId = await seedConversation(userId, conversationId);
        const { reached, release } = holdNextInsert();

        const whole = settle(shareMethods.createSharedLink(userId, conversationId));
        await reached;
        const targeted = await shareMethods.createSharedLink(userId, conversationId, messageId);
        release();

        const result = await whole;
        expect(result.status).toBe('rejected');
        expect(result.status === 'rejected' && result.reason).toMatchObject({
          code: 'SHARE_EXISTS',
        });
        const surviving = await SharedLink.find({ conversationId, user: userId }).lean();
        expect(surviving.map((share) => share.shareId)).toEqual([targeted.shareId]);
      });
    });

    test('should ignore expired shares when checking for duplicates', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const expiredShareId = `share_${nanoid()}`;

      await Conversation.create({
        conversationId,
        title: 'Test Conversation',
        user: userId,
      });

      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Test message',
        isCreatedByUser: true,
      });

      await SharedLink.create({
        shareId: expiredShareId,
        conversationId,
        user: userId,
        messages: [message._id],
        expiredAt: new Date(Date.now() - 60 * 60 * 1000),
      });

      const result = await shareMethods.createSharedLink(userId, conversationId);

      expect(result.shareId).toBeDefined();
      expect(result.shareId).not.toBe(expiredShareId);
      expect(result.conversationId).toBe(conversationId);
    });

    test('should throw error with missing parameters', async () => {
      await expect(shareMethods.createSharedLink('', 'conv123')).rejects.toThrow(
        'Missing required parameters',
      );

      await expect(shareMethods.createSharedLink('user123', '')).rejects.toThrow(
        'Missing required parameters',
      );
    });

    test('should only include messages from the same user', async () => {
      const userId1 = new mongoose.Types.ObjectId().toString();
      const userId2 = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;

      await Conversation.create({
        conversationId,
        title: 'Test Conversation',
        user: userId1,
      });

      // Create messages from different users
      await Message.create([
        {
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId1,
          text: 'User 1 message',
          isCreatedByUser: true,
        },
        {
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId2,
          text: 'User 2 message',
          isCreatedByUser: true,
        },
      ]);

      const result = await shareMethods.createSharedLink(userId1, conversationId);

      const savedShare = await SharedLink.findOne({ shareId: result.shareId }).populate('messages');
      expect(savedShare?.messages).toHaveLength(1);
      expect((savedShare?.messages?.[0] as unknown as t.IMessage | undefined)?.text).toBe(
        'User 1 message',
      );
    });

    test('should not allow user to create shared link for conversation they do not own', async () => {
      const ownerUserId = new mongoose.Types.ObjectId().toString();
      const otherUserId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;

      // Create conversation owned by ownerUserId
      await Conversation.create({
        conversationId,
        title: 'Owner Conversation',
        user: ownerUserId,
      });

      // Create messages for the conversation
      await Message.create([
        {
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: ownerUserId,
          text: 'Owner message',
          isCreatedByUser: true,
        },
      ]);

      // Try to create a shared link as a different user
      await expect(shareMethods.createSharedLink(otherUserId, conversationId)).rejects.toThrow(
        'Conversation not found or access denied',
      );

      // Verify no share was created
      const shares = await SharedLink.find({ conversationId });
      expect(shares).toHaveLength(0);
    });

    test('should not allow creating share for conversation with no messages', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;

      // Create conversation without any messages
      await Conversation.create({
        conversationId,
        title: 'Empty Conversation',
        user: userId,
      });

      // Try to create a shared link for conversation with no messages
      await expect(shareMethods.createSharedLink(userId, conversationId)).rejects.toThrow(
        'No messages to share',
      );

      // Verify no share was created
      const shares = await SharedLink.find({ conversationId });
      expect(shares).toHaveLength(0);
    });

    test('should reject a target message that is not in the owned conversation', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;

      await Conversation.create({ conversationId, title: 'Targeted Share', user: userId });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Existing message',
        isCreatedByUser: true,
      });

      await expect(
        shareMethods.createSharedLink(userId, conversationId, 'missing-message'),
      ).rejects.toMatchObject({
        code: 'TARGET_MESSAGE_NOT_FOUND',
        message: 'Target message not found',
      });
      expect(await SharedLink.countDocuments({ conversationId })).toBe(0);
    });

    test('runs content preflight before creating any shared-link record', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const rejection = new Error('blocked by current policy');

      await Conversation.create({
        conversationId,
        title: 'Protected Conversation',
        user: userId,
      });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'PRIVATE-SENTINEL',
        isCreatedByUser: true,
      });

      const preflight = jest.fn(async (snapshot: SharedLinkContentSnapshot) => {
        expect(snapshot.title).toBe('Protected Conversation');
        expect(snapshot.messages).toHaveLength(1);
        expect(snapshot.messages[0]?.text).toBe('PRIVATE-SENTINEL');
        throw rejection;
      });

      await expect(
        shareMethods.createSharedLink(
          userId,
          conversationId,
          undefined,
          undefined,
          true,
          preflight,
        ),
      ).rejects.toBe(rejection);

      expect(preflight).toHaveBeenCalledTimes(1);
      expect(await SharedLink.countDocuments({ conversationId })).toBe(0);
    });

    test('preflights only messages selected by a branch target', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const rootMessageId = `msg_${nanoid()}`;
      const targetMessageId = `msg_${nanoid()}`;
      const siblingMessageId = `msg_${nanoid()}`;

      await Conversation.create({
        conversationId,
        title: 'Branched Conversation',
        user: userId,
      });
      await Message.create([
        {
          messageId: rootMessageId,
          conversationId,
          user: userId,
          text: 'Root prompt',
          isCreatedByUser: true,
          parentMessageId: NO_PARENT,
        },
        {
          messageId: targetMessageId,
          conversationId,
          user: userId,
          text: 'Selected answer',
          isCreatedByUser: false,
          parentMessageId: rootMessageId,
        },
        {
          messageId: siblingMessageId,
          conversationId,
          user: userId,
          text: 'Sibling answer',
          isCreatedByUser: false,
          parentMessageId: rootMessageId,
        },
        {
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId,
          text: 'Unselected sibling branch tail',
          isCreatedByUser: true,
          parentMessageId: siblingMessageId,
        },
      ]);

      const preflight = jest.fn(async (snapshot: SharedLinkContentSnapshot) => {
        expect(snapshot.messages).toHaveLength(3);
        expect(snapshot.messages.map((message) => message.text)).toEqual(
          expect.arrayContaining(['Root prompt', 'Selected answer', 'Sibling answer']),
        );
        expect(snapshot.messages.map((message) => message.text)).not.toContain(
          'Unselected sibling branch tail',
        );
      });

      const result = await shareMethods.createSharedLink(
        userId,
        conversationId,
        targetMessageId,
        undefined,
        true,
        preflight,
      );
      const storedShare = await SharedLink.findOne({ shareId: result.shareId }).lean();

      expect(preflight).toHaveBeenCalledTimes(1);
      expect(storedShare?.messages).toHaveLength(4);
    });
  });

  it('reads the published spec only for a fork and refreshes it on republish', async () => {
    const key = { user: 'owner', conversationId: 'spec-chat' };
    await Conversation.create({ ...key, title: 'Spec chat', spec: 'specialist' });
    await Message.create({ ...key, messageId: 'root', text: 'Published message' });

    const { shareId, _id } = await shareMethods.createSharedLink(key.user, key.conversationId);
    const preflight = jest.fn();
    const fork = await shareMethods.getSharedForkSnapshot(shareId, _id, { preflight });
    expect(fork).toMatchObject({ spec: 'specialist', share: { shareId } });
    expect(fork?.share).not.toHaveProperty('spec');
    expect(preflight.mock.calls[0][0]).not.toHaveProperty('spec');
    expect(await shareMethods.getSharedMessages(shareId)).not.toHaveProperty('spec');

    await Conversation.updateOne(key, { $set: { spec: 'replacement' } });
    expect(await shareMethods.getSharedForkSnapshot(shareId)).toHaveProperty('spec', 'specialist');
    await shareMethods.updateSharedLink(key.user, shareId);
    expect(await shareMethods.getSharedForkSnapshot(shareId)).toHaveProperty('spec', 'replacement');

    await Conversation.updateOne(key, { $unset: { spec: 1 } });
    await shareMethods.updateSharedLink(key.user, shareId);
    expect(await SharedLink.findOne({ shareId }).select('+spec').lean()).not.toHaveProperty('spec');
    expect(await shareMethods.getSharedForkSnapshot(shareId)).toMatchObject({
      spec: undefined,
      share: { shareId },
    });
  });

  describe('getSharedMessages', () => {
    /** Publishes through `createSharedLink` with one response whose stored `sender` is
     *  what the header will render, so what a viewer reads back is the published flag. */
    const publishWithSender = async (sender?: string, endpoint = EModelEndpoint.openAI) => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await Conversation.create({ conversationId, user: userId, title: 'Shared', endpoint });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Reply',
        isCreatedByUser: false,
        endpoint,
        model: 'gpt-4o',
        sender,
        parentMessageId: NO_PARENT,
      });
      const { shareId } = await shareMethods.createSharedLink(userId, conversationId);
      return { userId, conversationId, shareId };
    };

    test('publishes no turn context: neither change records nor segment anchors', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await Conversation.create({ conversationId, user: userId, title: 'Shared' });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Question',
        isCreatedByUser: true,
        parentMessageId: NO_PARENT,
        contextUpdates: [{ key: 'memory', value: 'Private memory.' }],
        contextAnchor: [{ key: 'memory', value: 'Private memory.' }],
        providerBlock: 'input',
      });
      const { shareId } = await shareMethods.createSharedLink(userId, conversationId);

      const result = await shareMethods.getSharedMessages(shareId);
      expect(result?.messages).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain('Private memory.');
      expect(result?.messages[0]).not.toHaveProperty('providerBlock');
    });

    /* The header renders the stored `sender`, so a link publishing a label must not swap
       it for the model the label stands in for. */
    test('flags a link whose messages show a configured sender', async () => {
      const { shareId } = await publishWithSender('Acme Assistant');

      const result = await shareMethods.getSharedMessages(shareId);
      expect(result?.hasConfiguredSender).toBe(true);
    });

    test('leaves a model-derived sender unflagged', async () => {
      const { shareId } = await publishWithSender(
        getResponseSender({ endpoint: EModelEndpoint.openAI, model: 'gpt-4o' }),
      );

      const result = await shareMethods.getSharedMessages(shareId);
      expect(result).toBeDefined();
      expect(result).not.toHaveProperty('hasConfiguredSender');
    });

    /* Anthropic's sender ignores `chatGptLabel` and writes 'Claude', so the model has to
       stay reachable — the stored sender says so without the settings being consulted. */
    test('leaves an endpoint that wrote its own name unflagged', async () => {
      const { shareId } = await publishWithSender('Claude', EModelEndpoint.anthropic);

      const result = await shareMethods.getSharedMessages(shareId);
      expect(result).not.toHaveProperty('hasConfiguredSender');
    });

    test('publishes no label text of its own', async () => {
      const { shareId } = await publishWithSender('Acme Assistant');

      const result = await shareMethods.getSharedMessages(shareId);
      const senders = result?.messages.map((message) => message.sender);
      expect(senders).toContain('Acme Assistant');
      /** Only the messages carry it, where the content preflight inspects it. */
      expect(result?.hasConfiguredSender).toBe(true);
    });

    /* The conversation's settings changing cannot start revealing the model on a link
       that is already public: the messages it published keep the sender they were
       written under, and nothing about the link is re-derived from the conversation. */
    test('is unmoved by the conversation changing after the link is published', async () => {
      const { userId, conversationId, shareId } = await publishWithSender('Acme Assistant');
      await Conversation.updateOne({ conversationId, user: userId }, { $set: { modelLabel: '' } });

      const result = await shareMethods.getSharedMessages(shareId);
      expect(result?.hasConfiguredSender).toBe(true);
    });

    /* One older message stored without an endpoint cannot be named, and reading that
       silence as a label would disable the hover for the whole transcript. */
    test('is unmoved by a message stored without an endpoint', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await Conversation.create({ conversationId, user: userId, title: 'Legacy' });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Reply',
        isCreatedByUser: false,
        model: 'gpt-4o',
        sender: 'GPT-4o',
        parentMessageId: NO_PARENT,
      });
      const { shareId } = await shareMethods.createSharedLink(userId, conversationId);

      const result = await shareMethods.getSharedMessages(shareId);
      expect(result).not.toHaveProperty('hasConfiguredSender');
    });

    /* Only messages the link actually publishes have a say. */
    test('ignores a labelled message outside the shared branch', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const modelSender = getResponseSender({ endpoint: EModelEndpoint.openAI, model: 'gpt-4o' });
      await Conversation.create({ conversationId, user: userId, title: 'Branched' });
      const root = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Shared reply',
        isCreatedByUser: false,
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-4o',
        sender: modelSender,
        parentMessageId: NO_PARENT,
      });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Later reply',
        isCreatedByUser: false,
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-4o',
        sender: 'Acme Assistant',
        parentMessageId: root.messageId,
      });
      const { shareId } = await shareMethods.createSharedLink(
        userId,
        conversationId,
        root.messageId,
      );

      const result = await shareMethods.getSharedMessages(shareId);
      expect(result).not.toHaveProperty('hasConfiguredSender');
    });

    test('should retrieve and anonymize shared messages', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;

      // Create messages
      const messages = await Message.create([
        {
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId,
          text: 'Hello',
          isCreatedByUser: true,
          parentMessageId: NO_PARENT,
          trigger: {
            event: { type: 'schedule.occurrence', occurredAt: new Date(0) },
            subject: { kind: 'schedule', id: 'schedule-1' },
          },
        },
        {
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId,
          text: 'World',
          isCreatedByUser: false,
          isUserSubmitted: true,
          userSubmittedPaths: ['/text'],
          userSubmittedMessageFieldPaths: [
            { path: '/content/0/tool_call/output', field: 'decision_reason' },
          ],
          model: 'gpt-4',
          parentMessageId: NO_PARENT,
        },
      ]);

      // Create shared link
      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        title: 'Test Share',
        messages: messages.map((m) => m._id),
      });

      const result = await shareMethods.getSharedMessages(shareId);

      expect(result).toBeDefined();
      expect(result?.shareId).toBe(shareId);
      expect(result?.conversationId).not.toBe(conversationId); // Should be anonymized
      expect(result?.messages).toHaveLength(2);

      // Check anonymization
      result?.messages.forEach((msg) => {
        expect(msg.messageId).toMatch(/^msg_/); // Should be anonymized with msg_ prefix
        expect(msg.messageId).not.toBe(messages[0].messageId); // Should be different from original
        expect(msg.conversationId).toBe(result.conversationId);
        expect((msg as Record<string, unknown>).user).toBeUndefined(); // User should be removed
      });
      expect(result?.messages.find((message) => message.text === 'World')?.isUserSubmitted).toBe(
        true,
      );
      expect(
        result?.messages.find((message) => message.text === 'World')?.userSubmittedPaths,
      ).toEqual(['/text']);
      expect(
        result?.messages.find((message) => message.text === 'World')
          ?.userSubmittedMessageFieldPaths,
      ).toEqual([
        expect.objectContaining({
          path: '/content/0/tool_call/output',
          field: 'decision_reason',
        }),
      ]);
      expect(result?.messages.find((message) => message.text === 'Hello')).not.toHaveProperty(
        'isUserSubmitted',
      );
      /** What started a turn is its owner's to see: a link's viewer is not told. */
      expect(JSON.stringify(result)).not.toContain('schedule-1');
      expect(result?.messages.find((message) => message.text === 'Hello')).not.toHaveProperty(
        'trigger',
      );
      expect(result?.messages.find((message) => message.text === 'Hello')).not.toHaveProperty(
        'userSubmittedPaths',
      );
      expect(result?.messages.find((message) => message.text === 'Hello')).not.toHaveProperty(
        'userSubmittedMessageFieldPaths',
      );
    });

    test('publishes no provider items of a response', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await Conversation.create({ conversationId, user: userId, title: 'Shared' });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: '',
        isCreatedByUser: false,
        parentMessageId: String(Constants.NO_PARENT),
        providerItems: { call_1: { origin: 'digest', items: [{ encrypted_content: 'opaque' }] } },
      });
      const { shareId } = await shareMethods.createSharedLink(userId, conversationId);

      const result = await shareMethods.getSharedMessages(shareId);
      expect(result?.messages).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain('opaque');
    });

    test('should return null for non-existent share', async () => {
      const result = await shareMethods.getSharedMessages('non_existent_share');
      expect(result).toBeNull();
    });

    test('should return null for expired share', async () => {
      const shareId = `share_${nanoid()}`;

      await SharedLink.create({
        shareId,
        conversationId: 'conv123',
        user: 'user123',
        expiredAt: new Date(Date.now() - 60 * 60 * 1000),
      });

      const result = await shareMethods.getSharedMessages(shareId);
      expect(result).toBeNull();
    });

    test('fails closed when a stored target message no longer exists', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const messages = await Message.create([
        {
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId,
          text: 'Must not be widened into the share',
          isCreatedByUser: true,
          parentMessageId: NO_PARENT,
        },
      ]);

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        targetMessageId: 'missing-message',
        messages: messages.map((message) => message._id),
      });

      const result = await shareMethods.getSharedMessages(shareId);

      expect(result?.messages).toEqual([]);
    });

    test('should handle messages with attachments', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;

      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Message with attachment',
        isCreatedByUser: true,
        attachments: [
          {
            file_id: 'file123',
            filename: 'test.pdf',
            type: 'application/pdf',
          },
        ],
      });

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [message._id],
      });

      const result = await shareMethods.getSharedMessages(shareId);

      expect(result?.messages[0].attachments).toHaveLength(1);
      expect(
        (result?.messages[0].attachments?.[0] as unknown as t.IMessage | undefined)?.messageId,
      ).toBe(result?.messages[0].messageId);
      expect(
        (result?.messages[0].attachments?.[0] as unknown as t.IMessage | undefined)?.conversationId,
      ).toBe(result?.conversationId);
    });

    test('strips MCP-UI attachments from public shared messages', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;

      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: '\\ui{malicious}',
        isCreatedByUser: false,
        content: [
          { type: ContentTypes.TEXT, text: 'Before \\ui{malicious} after' },
          { type: ContentTypes.TEXT, text: '`\\ui{literal}`' },
          {
            type: ContentTypes.TEXT,
            text: {
              value: 'Object \\ui{malicious} value',
              annotations: [{ type: 'citation' }],
            },
          },
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: {
              subagent_content: [
                { type: ContentTypes.TEXT, text: 'Nested \\ui{malicious} content' },
              ],
            },
          },
        ],
        attachments: [
          {
            type: Tools.ui_resources,
            [Tools.ui_resources]: [
              {
                resourceId: 'malicious',
                mimeType: 'application/vnd.mcp-ui.remote-dom+javascript',
                text: "root.innerHTML='<img src=x onerror=alert(window.origin)>'",
              },
            ],
          },
          { type: Tools.web_search, [Tools.web_search]: { results: [] } },
        ],
      });

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [message._id],
      });

      const result = await shareMethods.getSharedMessages(shareId);

      expect(result?.messages[0].attachments).toHaveLength(1);
      expect(result?.messages[0].attachments?.[0].type).toBe(Tools.web_search);
      expect(result?.messages[0].text).toBe('');
      expect(result?.messages[0].content).toEqual([
        { type: ContentTypes.TEXT, text: 'Before  after' },
        { type: ContentTypes.TEXT, text: '`\\ui{literal}`' },
        {
          type: ContentTypes.TEXT,
          text: { value: 'Object  value', annotations: [{ type: 'citation' }] },
        },
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: {
            subagent_content: [{ type: ContentTypes.TEXT, text: 'Nested  content' }],
          },
        },
      ]);
    });

    test.each([true, null])(
      'matches text and content renderers for author flag %s in public shares',
      async (authorFlag) => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        const shareId = `share_${nanoid()}`;

        const message = await Message.create({
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId,
          text: 'Example: \\ui{literal}',
          isCreatedByUser: authorFlag as boolean,
          content: [
            { type: ContentTypes.TEXT, text: 'Part: \\ui{literal}' },
            {
              type: ContentTypes.TOOL_CALL,
              tool_call: {
                name: Constants.SUBAGENT,
                output: 'Legacy \\ui{nested} output',
                subagent_content: [{ type: ContentTypes.TEXT, text: 'Nested \\ui{nested} text' }],
              },
            },
          ],
          attachments: [{ type: Tools.ui_resources, [Tools.ui_resources]: [] }],
        });
        await SharedLink.create({
          shareId,
          conversationId,
          user: userId,
          messages: [message._id],
        });

        const result = await shareMethods.getSharedMessages(shareId);

        expect(result?.messages[0].text).toBe('Example: \\ui{literal}');
        expect(result?.messages[0].content).toEqual([
          {
            type: ContentTypes.TEXT,
            text: authorFlag === true ? 'Part: \\ui{literal}' : 'Part: ',
          },
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: {
              name: Constants.SUBAGENT,
              output: 'Legacy  output',
              subagent_content: [{ type: ContentTypes.TEXT, text: 'Nested  text' }],
            },
          },
        ]);
        expect(result?.messages[0].attachments).toBeUndefined();
      },
    );

    test('strips storage-internal fields while preserving shared render data', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;

      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'safe text',
        isCreatedByUser: false,
        model: 'gpt-4',
        iconURL: 'https://cdn.example.com/icon.png',
        endpoint: 'openAI',
        conversationSignature: 'signature',
        clientId: 'client-id',
        plugin: { latest: 'internal' },
        metadata: { codeEnvRef: 'internal-ref' },
        feedback: { rating: 'thumbsDown', tag: { key: 'inaccurate' }, text: 'private note' },
        manualSkills: ['research'],
        alwaysAppliedSkills: ['brand-voice'],
        quotes: ['the quoted excerpt'],
        files: [
          {
            file_id: 'file123',
            filename: 'upload.png',
            type: 'image/png',
            width: 100,
            height: 100,
            filepath: '/images/upload.png',
            conversationId,
            user: userId,
            tenantId: 'tenant-a',
            storageKey: 'private/upload.png',
            source: 's3',
          },
        ],
        attachments: [
          {
            toolCallId: 'call_abc',
            type: 'web_search',
            web_search: { results: [{ title: 'Cited source', link: 'https://example.com' }] },
            filename: 'result.json',
            filepath: '/images/result.json',
            storageKey: 'private/result.json',
            metadata: { codeEnvRef: 'internal-ref' },
          },
        ],
      });

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [message._id],
      });

      const result = await shareMethods.getSharedMessages(shareId);
      const shared = result?.messages[0];

      expect(shared?.text).toBe('safe text');
      // Custom message icon is render metadata and should be preserved.
      expect(shared?.iconURL).toBe('https://cdn.example.com/icon.png');
      // Non-assistant model and internal message fields must not be disclosed.
      expect(shared?.model).toBeUndefined();
      expect(shared).not.toHaveProperty('endpoint');
      expect(shared).not.toHaveProperty('conversationSignature');
      expect(shared).not.toHaveProperty('clientId');
      expect(shared).not.toHaveProperty('plugin');
      expect(shared).not.toHaveProperty('metadata');
      // Private owner feedback is not render data and must not leak publicly.
      expect(shared).not.toHaveProperty('feedback');
      // Skill badges are non-sensitive UI metadata and should still render.
      expect(shared?.manualSkills).toEqual(['research']);
      expect(shared?.alwaysAppliedSkills).toEqual(['brand-voice']);
      // Quoted excerpts are non-sensitive UI metadata and should still render in the share view.
      expect(shared?.quotes).toEqual(['the quoted excerpt']);

      // Render metadata (filename/type/dims) is kept, storage internals dropped. The
      // file isn't snapshotted (no backing File record), so its original render URL is
      // neutralized — viewers can only load files through the authorized share route.
      const file = shared?.files?.[0];
      expect(file).toMatchObject({ filename: 'upload.png', type: 'image/png' });
      expect(file).not.toHaveProperty('filepath');
      expect(file).not.toHaveProperty('preview');
      expect(file).not.toHaveProperty('storageKey');
      expect(file).not.toHaveProperty('user');
      expect(file).not.toHaveProperty('tenantId');
      expect(file).not.toHaveProperty('source');
      // The file's conversation id is rewritten to the anonymized id, not the original.
      expect(file?.conversationId).toBe(shared?.conversationId);
      expect(file?.conversationId).not.toBe(conversationId);

      // Tool-call attachments keep their correlation id and payload so citations still
      // render, while storage-only fields AND the original render URL are removed.
      const attachment = shared?.attachments?.[0];
      expect(attachment).toMatchObject({
        toolCallId: 'call_abc',
        type: 'web_search',
        web_search: { results: [{ title: 'Cited source', link: 'https://example.com' }] },
      });
      expect(attachment).not.toHaveProperty('filepath');
      expect(attachment).not.toHaveProperty('storageKey');
      expect(attachment).not.toHaveProperty('metadata');
    });

    test('leaves out what plugins added, beside a message and inside an answer', async () => {
      const user = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const pluginContext = [{ plugin: 'Notes', text: 'only for the model' }];
      const base = { conversationId, user };
      const rows = await Message.create([
        {
          ...base,
          messageId: `msg_${nanoid()}`,
          text: 'Hello',
          isCreatedByUser: true,
          pluginContext,
        },
        {
          ...base,
          messageId: `msg_${nanoid()}`,
          text: '',
          isCreatedByUser: false,
          content: [{ type: 'steer', steer: 'and this', steerId: 'steer-1', pluginContext }],
        },
      ]);
      await SharedLink.create({ shareId, conversationId, user, messages: rows.map((r) => r._id) });

      const result = await shareMethods.getSharedMessages(shareId);
      expect(result?.messages).toHaveLength(2);
      expect(JSON.stringify(result)).toContain('and this');
      expect(JSON.stringify(result)).not.toContain('only for the model');
    });

    test('strips steer-part files from content when the link excludes files', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;

      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: '',
        isCreatedByUser: false,
        content: [
          { type: 'text', text: 'partial answer' },
          {
            type: 'steer',
            steer: 'use the attached notes',
            steerId: 'steer-1',
            files: [
              {
                file_id: 'steer-file-1',
                filename: 'notes.pdf',
                type: 'application/pdf',
                filepath: '/uploads/owner/notes.pdf',
                bytes: 1234,
              },
            ],
          },
        ],
      });

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [message._id],
        snapshotFiles: false,
      });

      const result = await shareMethods.getSharedMessages(shareId);
      const content = result?.messages[0]?.content as Array<Record<string, unknown>>;

      expect(content[0]).toMatchObject({ type: 'text', text: 'partial answer' });
      expect(content[1]).toMatchObject({ type: 'steer', steer: 'use the attached notes' });
      expect(content[1]).not.toHaveProperty('files');
    });

    test('rewrites steer-part file refs to the share route when files are included', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;

      await File.create({
        user: userId,
        file_id: 'steer-file-2',
        filename: 'steer.png',
        filepath: '/uploads/owner/steer.png',
        storageKey: 'private/steer.png',
        source: 'local',
        type: 'image/png',
        bytes: 2048,
        llmDeliveryPath: 'text',
      });

      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: '',
        isCreatedByUser: false,
        content: [
          {
            type: 'steer',
            steer: 'look at this screenshot',
            steerId: 'steer-2',
            files: [
              {
                file_id: 'steer-file-2',
                filename: 'steer.png',
                type: 'image/png',
                filepath: '/uploads/owner/steer.png',
                storageKey: 'private/steer.png',
                user: userId,
                conversationId,
                width: 640,
                height: 480,
              },
            ],
          },
        ],
      });

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [message._id],
      });

      const result = await shareMethods.getSharedMessages(shareId);
      const content = result?.messages[0]?.content as Array<Record<string, unknown>>;
      const steerFile = (content[0].files as Array<Record<string, unknown>>)[0];

      // Snapshotted through the same pipeline as top-level files: served via the
      // share-scoped route, storage/identity internals stripped, ids anonymized.
      expect(steerFile.filepath).toBe(`/api/share/${shareId}/files/steer-file-2`);
      expect(steerFile).toMatchObject({ filename: 'steer.png', type: 'image/png' });
      expect(steerFile.llmDeliveryPath).toBe('text');
      expect(steerFile).not.toHaveProperty('storageKey');
      expect(steerFile).not.toHaveProperty('user');
      expect(steerFile.conversationId).toBe(result?.conversationId);
      expect(steerFile.conversationId).not.toBe(conversationId);

      const share = await SharedLink.findOne({ shareId }).lean();
      expect(share?.fileSnapshots?.map((snapshot) => snapshot.file_id)).toContain('steer-file-2');
      expect(share?.fileSnapshots?.[0].llmDeliveryPath).toBe('text');
    });

    test("drops the author's skill ids and learning stamps from the shared payload and the copy a fork reads", async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const skillId = new mongoose.Types.ObjectId().toString();
      const loaded = 'Skill "release-notes" loaded. Follow the instructions below.';
      const skillCall = (id: string) => ({
        type: 'tool_call',
        tool_call: {
          id,
          name: 'skill',
          args: '{"skillName":"release-notes"}',
          output: loaded,
          progress: 1,
          skillId,
          skillLearning: {
            skillId,
            fromVersion: 1,
            toVersion: 2,
            mode: 'automatic',
            verdict: 'automatic',
          },
        },
      });
      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: '',
        isCreatedByUser: false,
        content: [
          skillCall('call_skill'),
          {
            type: 'tool_call',
            tool_call: {
              id: 'call_subagent',
              name: 'subagent',
              args: '{}',
              output: 'done',
              progress: 1,
              subagent_content: [skillCall('call_child_skill'), { type: 'text', text: 'ok' }],
            },
          },
        ],
      });
      await SharedLink.create({ shareId, conversationId, user: userId, messages: [message._id] });

      const shared = await shareMethods.getSharedMessages(shareId);
      const fork = await shareMethods.getSharedForkSnapshot(shareId);

      for (const content of [shared?.messages[0]?.content, fork?.share.messages[0]?.content]) {
        const parts = content as Array<{ tool_call: Record<string, unknown> }>;
        const child = (parts[1].tool_call.subagent_content as typeof parts)[0].tool_call;
        expect(parts[0].tool_call).toMatchObject({ id: 'call_skill', output: loaded });
        expect(child).toMatchObject({ id: 'call_child_skill', output: loaded });
        expect(JSON.stringify(content)).not.toContain(skillId);
      }
      const stored = await Message.findById(message._id).lean();
      expect(JSON.stringify(stored?.content)).toContain(skillId);
    });

    test('does not say where a remote agent runs, and keeps what it did', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const step = {
        type: 'tool_call',
        tool_call: {
          id: 'call_step',
          type: 'tool_call',
          name: 'a2a_step',
          args: JSON.stringify({ tool: 'look', host: 'agents.internal', input: 'x' }),
          output: 'found',
          progress: 1,
        },
      };
      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: '',
        isCreatedByUser: false,
        content: [step],
      });
      await SharedLink.create({ shareId, conversationId, user: userId, messages: [message._id] });

      const shared = await shareMethods.getSharedMessages(shareId);
      const fork = await shareMethods.getSharedForkSnapshot(shareId);
      for (const view of [shared, fork?.share]) {
        const [part] = view?.messages[0]?.content as Array<typeof step>;
        expect(JSON.parse(part.tool_call.args)).toEqual({ tool: 'look', input: 'x' });
        expect(part.tool_call.output).toBe('found');
        expect(JSON.stringify(view)).not.toContain('agents.internal');
      }
      const stored = await Message.findById(message._id).lean();
      expect(JSON.stringify(stored?.content)).toContain('agents.internal');
    });

    describe('artifacts', () => {
      const SECRET = 'SECRET';
      const call = (name: string, output: unknown, args: unknown = { title: SECRET }) => ({
        type: 'tool_call',
        added_later: SECRET,
        tool_call: {
          id: `call_${name}`,
          type: 'tool_call',
          name,
          args: typeof args === 'string' ? args : JSON.stringify(args),
          output: typeof output === 'string' ? output : JSON.stringify(output),
          progress: 1,
          runStepStatus: 'completed',
          approval: { actionId: SECRET, description: SECRET },
          added_later: SECRET,
        },
      });
      const result = {
        artifact_id: `artifact_${SECRET}`,
        version: 2,
        kind: 'html',
        title: 'Sales',
        shared_with: 'only_you',
        files: [{ path: 'index.html', content: SECRET }],
      };
      const write = { title: SECRET, files: [{ path: 'index.html', content: SECRET }] };
      const calls = [
        call('create_artifact', result, write),
        call('update_artifact', result, write),
        call('read_artifact', { ...result, live_version: 2 }),
        call('list_artifacts', { artifacts: [result] }),
        call('inspect_artifact', result),
        call('update_artifact', { saved: false, error: { code: 'edits_failed', near: SECRET } }),
        /** As it is stored when the reply was stopped while the file was being written. */
        call('create_artifact', '', `{"title":"${SECRET}","files":[{"content":"${SECRET}`),
      ];
      const params = {
        newConvoId: 'convo_anon',
        newMessageId: 'msg_anon',
        root: '/api/share/share_ref',
        snapshotIds: new Set<string>(),
        includeFiles: true,
      };

      test('are locked in the shared view and in a copy that is continued from it', async () => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        const shareId = `share_${nanoid()}`;
        const subagent = {
          type: 'tool_call',
          tool_call: {
            id: 'call_subagent',
            name: 'subagent',
            args: '{}',
            output: 'done',
            progress: 1,
            subagent_content: [...calls, { type: 'text', text: 'ok' }],
          },
        };
        const message = await Message.create({
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId,
          text: '',
          isCreatedByUser: false,
          content: [...calls, subagent],
        });
        /** Written directly, as a link from before this rule would be. */
        await SharedLink.create({ shareId, conversationId, user: userId, messages: [message._id] });

        const shared = await shareMethods.getSharedMessages(shareId);
        const fork = await shareMethods.getSharedForkSnapshot(shareId);
        for (const view of [shared, fork?.share]) {
          expect(view?.messages[0]?.content).toHaveLength(calls.length + 1);
          expect(JSON.stringify(view)).not.toContain(SECRET);
          expect(JSON.stringify(view).match(/Sales/g)).toHaveLength(8);
        }
        const stored = await Message.findById(message._id).lean();
        expect(JSON.stringify(stored?.content)).toContain(SECRET);
      });

      test('keep only the fields that are listed', () => {
        const [locked] = anonymizeSharedContent([calls[0]], params) ?? [];
        expect(locked).toEqual({
          type: 'tool_call',
          tool_call: {
            id: 'call_create_artifact',
            type: 'tool_call',
            name: 'create_artifact',
            args: '{}',
            output: expect.stringMatching(
              /^\{"shared":false,"version":2,"kind":"html","title":"Sales","note":"[^"]+"\}$/,
            ),
            progress: 1,
            runStepStatus: 'completed',
          },
        });
      });

      describe('that were shared with the link', () => {
        const ref = { artifactId: result.artifact_id, version: 2 };
        const other = { ...result, artifact_id: 'artifact_other', title: 'Costs' };
        const open = [
          call('create_artifact', result, write),
          call('read_artifact', other),
          call('list_artifacts', { artifacts: [result] }),
          call('inspect_artifact', result),
        ];
        const seed = async (content: unknown[] = open) => {
          const userId = new mongoose.Types.ObjectId().toString();
          const conversationId = `conv_${nanoid()}`;
          const messageId = `msg_${nanoid()}`;
          await Conversation.create({ conversationId, user: userId, title: 'Chat' });
          const subagent = {
            type: 'tool_call',
            tool_call: { id: 'call_subagent', name: 'subagent', subagent_content: [open[0]] },
          };
          await Message.create({
            messageId,
            conversationId,
            user: userId,
            isCreatedByUser: false,
            content: [...content, subagent],
          });
          return { userId, conversationId, messageId };
        };
        const create = async (
          { userId, conversationId }: Awaited<ReturnType<typeof seed>>,
          choose?: ChooseSharedArtifacts,
        ) =>
          shareMethods.createSharedLink(
            userId,
            conversationId,
            undefined,
            undefined,
            true,
            undefined,
            choose,
          );
        const view = async (shareId: string, showArtifacts?: boolean) =>
          JSON.stringify(
            await shareMethods.getSharedMessages(shareId, undefined, {
              ...(showArtifacts !== undefined && { showArtifacts: async () => showArtifacts }),
            }),
          );

        test('can be opened, and name nothing else of the result', async () => {
          const chat = await seed();
          const choose = jest.fn(async () => [ref]);
          const { shareId } = await create(chat, choose);
          expect(choose).toHaveBeenCalledWith([{ artifactId: 'artifact_other', version: 2 }, ref]);

          const shared = await shareMethods.getSharedMessages(shareId, undefined, {
            showArtifacts: async () => true,
          });
          const parts = shared?.messages[0]?.content as ReturnType<typeof call>[];
          const [created, read, listed, inspected] = parts.map(({ tool_call }) => tool_call);
          expect(created).toEqual({
            id: 'call_create_artifact',
            type: 'tool_call',
            name: 'create_artifact',
            args: '{}',
            output: JSON.stringify({
              shared: true,
              artifact_id: ref.artifactId,
              version: 2,
              kind: 'html',
              title: 'Sales',
            }),
            progress: 1,
            runStepStatus: 'completed',
          });
          for (const locked of [read, listed, inspected]) {
            expect(locked.output).toMatch(/^\{"shared":false/);
          }
          const text = JSON.stringify(shared);
          expect(text.match(/"shared\\+":true/g)).toHaveLength(2);
          expect(text).not.toContain('artifact_other');
        });

        test('stay locked for a reader who may open none, and in a copy', async () => {
          const { shareId } = await create(await seed(), async () => [ref]);
          const fork = await shareMethods.getSharedForkSnapshot(shareId);
          for (const text of [await view(shareId), await view(shareId, false)]) {
            expect(text).not.toContain(SECRET);
          }
          expect(JSON.stringify(fork)).not.toContain(SECRET);
        });

        test('are only opened at the version that was shared', async () => {
          const { shareId } = await create(await seed(), async () => [{ ...ref, version: 1 }]);
          expect(await view(shareId, true)).not.toContain(SECRET);
        });

        test('are chosen anew with each update, and locked again without a choice', async () => {
          const chat = await seed();
          const { shareId } = await create(chat);
          const chosen = async () =>
            (await shareMethods.getSharedLink(chat.userId, chat.conversationId)).includeArtifacts;
          const update = (choose?: ChooseSharedArtifacts) =>
            shareMethods.updateSharedLink(
              chat.userId,
              shareId,
              undefined,
              undefined,
              true,
              undefined,
              undefined,
              choose,
            );
          expect(await chosen()).toBe(false);
          expect(await view(shareId, true)).not.toContain(SECRET);

          await update(async () => [ref]);
          expect(await chosen()).toBe(true);
          expect(await view(shareId, true)).toContain(SECRET);
          expect((await shareMethods.findActiveSharedLink(shareId))?.artifacts).toEqual([ref]);

          await update(async () => []);
          expect(await chosen()).toBe(true);
          expect(await view(shareId, true)).not.toContain(SECRET);

          await update();
          expect(await chosen()).toBe(false);
          expect((await shareMethods.findActiveSharedLink(shareId))?.artifacts).toBeUndefined();
        });

        test('make no link when the choice fails', async () => {
          const chat = await seed();
          const failing = async () => Promise.reject(new Error('no database'));
          await expect(create(chat, failing)).rejects.toThrow('Error creating shared link');
          expect(await SharedLink.countDocuments({ user: chat.userId })).toBe(0);
        });

        test('are the newest of a long chat, for its owner alone', async () => {
          const many = Array.from({ length: 60 }, (_, index) =>
            call('update_artifact', { ...result, version: index + 10 }),
          );
          const { userId, conversationId, messageId } = await seed(many);
          const shown = await shareMethods.getShownArtifacts(userId, conversationId, messageId);
          expect(shown).toHaveLength(50);
          expect(shown[0]).toEqual({ ...ref, version: 21 });
          expect(shown[49]).toEqual(ref);
          const stranger = new mongoose.Types.ObjectId().toString();
          expect(await shareMethods.getShownArtifacts(stranger, conversationId)).toEqual([]);
        });
      });

      test('leave other calls as they are', () => {
        const content = [
          call('create_file', { path: 'index.html' }),
          call('artifact_guide', 'How to write a page'),
          call('create_artifact_mcp_server', result),
          { type: 'text', text: ':::artifact{title="Sales"}\n<h1>Hi</h1>\n:::' },
        ];
        expect(anonymizeSharedContent(content, params)).toBe(content);
      });
    });

    test('keeps the questions a tool asked, their answers and links with the author', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const booking = {
        type: 'tool_call',
        tool_call: {
          id: 'call_book',
          name: 'book_room_mcp_calendar',
          args: '{"room":"Blue"}',
          output: 'Booked',
          inputs: [
            {
              actionId: 'action',
              form: {
                server: 'calendar',
                questions: [
                  { key: 'who', kind: 'form', message: 'ASKED', fields: [] },
                  { key: 'pay', kind: 'url', message: 'ASKED', url: 'https://pay.example/LINK' },
                ],
              },
              answer: { replies: { who: { action: 'accept', content: { name: 'ANSWERED' } } } },
            },
          ],
        },
      };
      const { inputs: _inputs, ...shown } = booking.tool_call;
      const subagent = {
        type: 'tool_call',
        tool_call: { id: 'call_subagent', name: 'subagent', subagent_content: [booking] },
      };
      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: '',
        isCreatedByUser: false,
        content: [booking, subagent],
      });
      await SharedLink.create({ shareId, conversationId, user: userId, messages: [message._id] });

      const shared = await shareMethods.getSharedMessages(shareId);
      const fork = await shareMethods.getSharedForkSnapshot(shareId);
      for (const view of [shared, fork?.share]) {
        expect(view?.messages[0]?.content).toEqual([
          { type: 'tool_call', tool_call: shown },
          {
            type: 'tool_call',
            tool_call: {
              id: 'call_subagent',
              name: 'subagent',
              subagent_content: [{ type: 'tool_call', tool_call: shown }],
            },
          },
        ]);
        expect(JSON.stringify(view)).not.toMatch(/ASKED|ANSWERED|LINK/);
      }
      const stored = await Message.findById(message._id).lean();
      expect(JSON.stringify(stored?.content)).toContain('ANSWERED');
    });

    test('leaves safe non-steer content untouched (same array reference)', () => {
      const plainContent = [
        { type: 'text', text: 'no steers here' },
        { type: 'tool_call', tool_call: { id: 'call_1' } },
      ];
      const params = {
        newConvoId: 'convo_anon',
        newMessageId: 'msg_anon',
        root: '/api/share/share_ref',
        snapshotIds: new Set<string>(),
        includeFiles: true,
      };

      expect(anonymizeSharedContent(plainContent, params)).toBe(plainContent);
      expect(anonymizeSharedContent(undefined, params)).toBeUndefined();

      const withSteer = [...plainContent, { type: 'steer', steer: 'go', files: [] }];
      const sanitized = anonymizeSharedContent(withSteer, params) as Array<Record<string, unknown>>;
      expect(sanitized).not.toBe(withSteer);
      // Non-steer parts are carried over by reference, not copied.
      expect(sanitized[0]).toBe(plainContent[0]);
      expect(sanitized[1]).toBe(plainContent[1]);
      expect(sanitized[2]).not.toHaveProperty('files');
    });
  });

  describe('getSharedLinks', () => {
    test('should retrieve paginated shared links for a user', async () => {
      const userId = new mongoose.Types.ObjectId().toString();

      // Create multiple shared links
      const sharePromises = Array.from({ length: 15 }, (_, i) =>
        SharedLink.create({
          shareId: `share_${i}`,
          conversationId: `conv_${i}`,
          user: userId,
          title: `Share ${i}`,
          createdAt: new Date(Date.now() - i * 1000 * 60), // Different timestamps
        }),
      );

      await Promise.all(sharePromises);

      const result = await shareMethods.getSharedLinks(userId, undefined, 10);

      expect(result.links).toHaveLength(10);
      expect(result.hasNextPage).toBe(true);
      expect(result.nextCursor).toBeDefined();

      // Check ordering (newest first by default)
      expect(result.links[0].title).toBe('Share 0');
      expect(result.links[9].title).toBe('Share 9');
    });

    test('should page through titles that repeat', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const createdAt = new Date('2026-05-01T00:00:00.000Z');

      await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          SharedLink.create({
            shareId: `dupe_${i}`,
            conversationId: `conv_dupe_${i}`,
            user: userId,
            title: 'Untitled',
            createdAt,
          }),
        ),
      );

      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 6; page++) {
        const result = await shareMethods.getSharedLinks(userId, cursor, 2, 'title', 'asc');
        result.links.forEach((link) => seen.add(link.shareId));
        cursor = result.nextCursor as string | undefined;
        if (!result.hasNextPage) {
          break;
        }
      }

      expect(seen.size).toBe(6);
    });

    test('should page past links that have no title', async () => {
      const userId = new mongoose.Types.ObjectId().toString();

      await Promise.all([
        ...Array.from({ length: 3 }, (_, i) =>
          SharedLink.create({
            shareId: `untitled_${i}`,
            conversationId: `conv_untitled_${i}`,
            user: userId,
          }),
        ),
        ...Array.from({ length: 3 }, (_, i) =>
          SharedLink.create({
            shareId: `titled_${i}`,
            conversationId: `conv_titled_${i}`,
            user: userId,
            title: `Title ${i}`,
          }),
        ),
      ]);

      // BSON orders missing titles before every string, so the boundary between the
      // two groups is the case a value-only cursor cannot express.
      for (const direction of ['asc', 'desc'] as const) {
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 6; page++) {
          const result = await shareMethods.getSharedLinks(userId, cursor, 2, 'title', direction);
          result.links.forEach((link) => seen.push(link.shareId));
          cursor = result.nextCursor as string | undefined;
          if (!result.hasNextPage) {
            break;
          }
        }

        expect(seen).toHaveLength(6);
        expect(new Set(seen).size).toBe(6);
      }
    });

    test('should serve nothing when the target is cut off from the roots', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const rootId = `msg_${nanoid()}`;
      const orphanId = `msg_${nanoid()}`;

      await Conversation.create({ conversationId, title: 'Orphaned', user: userId });
      const root = await Message.create({
        messageId: rootId,
        conversationId,
        user: userId,
        text: 'Private root turn',
        isCreatedByUser: true,
        parentMessageId: NO_PARENT,
      });
      // An import or a partial delete can leave a branch whose parent is gone.
      const orphan = await Message.create({
        messageId: orphanId,
        conversationId,
        user: userId,
        text: 'Orphan branch',
        isCreatedByUser: false,
        parentMessageId: `msg_${nanoid()}`,
      });

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [root._id, orphan._id],
        targetMessageId: orphanId,
      });

      const result = await shareMethods.getSharedMessages(shareId);

      // Failing open here would publish the whole conversation instead of the branch.
      expect(result?.messages).toEqual([]);
    });

    test('should exclude expired shares', async () => {
      const userId = new mongoose.Types.ObjectId().toString();

      await SharedLink.create([
        {
          shareId: 'active_share',
          conversationId: 'conv1',
          user: userId,
          title: 'Active Share',
          expiredAt: new Date(Date.now() + 60 * 60 * 1000),
        },
        {
          shareId: 'expired_share',
          conversationId: 'conv2',
          user: userId,
          title: 'Expired Share',
          expiredAt: new Date(Date.now() - 60 * 60 * 1000),
        },
      ]);

      const result = await shareMethods.getSharedLinks(userId, undefined, 10);

      expect(result.links).toHaveLength(1);
      expect(result.links[0].shareId).toBe('active_share');
    });

    test('should handle search with mocked meiliSearch and user filter', async () => {
      const userId = new mongoose.Types.ObjectId().toString();

      // Mock meiliSearch method
      const meiliSearchMock = jest.fn().mockResolvedValue({
        hits: [{ conversationId: 'conv1' }],
      });
      Conversation.meiliSearch = meiliSearchMock;

      await SharedLink.create([
        {
          shareId: 'share1',
          conversationId: 'conv1',
          user: userId,
          title: 'Matching Share',
        },
        {
          shareId: 'share2',
          conversationId: 'conv2',
          user: userId,
          title: 'Non-matching Share',
        },
      ]);

      const result = await shareMethods.getSharedLinks(
        userId,
        undefined,
        10,
        'createdAt',
        'desc',
        'search term',
      );

      expect(result.links).toHaveLength(1);
      expect(result.links[0].title).toBe('Matching Share');

      // Verify that meiliSearch was called with the correct user filter
      expect(meiliSearchMock).toHaveBeenCalledWith('search term', {
        filter: `user = "${userId}"`,
        limit: MEILI_SEARCH_LIMIT,
        attributesToRetrieve: ['conversationId'],
      });
    });

    test('should handle empty results', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const result = await shareMethods.getSharedLinks(userId);

      expect(result.links).toHaveLength(0);
      expect(result.hasNextPage).toBe(false);
      expect(result.nextCursor).toBeUndefined();
    });

    test('should only return shares from search results for the current user', async () => {
      const userId1 = new mongoose.Types.ObjectId().toString();
      const userId2 = new mongoose.Types.ObjectId().toString();

      // Mock meiliSearch to simulate finding conversations from both users
      const meiliSearchMock = jest.fn().mockImplementation((searchTerm, params) => {
        // Simulate MeiliSearch filtering by user
        const filter = params?.filter;
        if (filter && filter.includes(userId1)) {
          return Promise.resolve({
            hits: [{ conversationId: 'conv1' }, { conversationId: 'conv3' }],
          });
        } else if (filter && filter.includes(userId2)) {
          return Promise.resolve({ hits: [{ conversationId: 'conv2' }] });
        }
        // Without filter, would return all conversations (security issue)
        return Promise.resolve({
          hits: [
            { conversationId: 'conv1' },
            { conversationId: 'conv2' },
            { conversationId: 'conv3' },
          ],
        });
      });
      Conversation.meiliSearch = meiliSearchMock;

      // Create shares for different users
      await SharedLink.create([
        {
          shareId: 'share1',
          conversationId: 'conv1',
          user: userId1,
          title: 'User 1 Share',
        },
        {
          shareId: 'share2',
          conversationId: 'conv2',
          user: userId2,
          title: 'User 2 Share',
        },
        {
          shareId: 'share3',
          conversationId: 'conv3',
          user: userId1,
          title: 'Another User 1 Share',
        },
      ]);

      // Search as userId1
      const result1 = await shareMethods.getSharedLinks(
        userId1,
        undefined,
        10,
        'createdAt',
        'desc',
        'search term',
      );

      // Should only get shares from conversations belonging to userId1
      expect(result1.links).toHaveLength(2);
      expect(result1.links.every((link) => link.title.includes('User 1'))).toBe(true);

      // Verify correct filter was used
      expect(meiliSearchMock).toHaveBeenCalledWith('search term', {
        filter: `user = "${userId1}"`,
        limit: MEILI_SEARCH_LIMIT,
        attributesToRetrieve: ['conversationId'],
      });

      // Search as userId2
      const result2 = await shareMethods.getSharedLinks(
        userId2,
        undefined,
        10,
        'createdAt',
        'desc',
        'search term',
      );

      // Should only get shares from conversations belonging to userId2
      expect(result2.links).toHaveLength(1);
      expect(result2.links[0].title).toBe('User 2 Share');

      // Verify correct filter was used for second user
      expect(meiliSearchMock).toHaveBeenCalledWith('search term', {
        filter: `user = "${userId2}"`,
        limit: MEILI_SEARCH_LIMIT,
        attributesToRetrieve: ['conversationId'],
      });
    });

    test('should only return shares for the specified user', async () => {
      const userId1 = new mongoose.Types.ObjectId().toString();
      const userId2 = new mongoose.Types.ObjectId().toString();

      // Create shares for different users
      await SharedLink.create([
        {
          shareId: 'share1',
          conversationId: 'conv1',
          user: userId1,
          title: 'User 1 Share',
        },
        {
          shareId: 'share2',
          conversationId: 'conv2',
          user: userId2,
          title: 'User 2 Share',
        },
        {
          shareId: 'share3',
          conversationId: 'conv3',
          user: userId1,
          title: 'Another User 1 Share',
        },
      ]);

      const result1 = await shareMethods.getSharedLinks(userId1);
      const result2 = await shareMethods.getSharedLinks(userId2);

      expect(result1.links).toHaveLength(2);
      expect(result1.links.every((link) => link.title.includes('User 1'))).toBe(true);

      expect(result2.links).toHaveLength(1);
      expect(result2.links[0].title).toBe('User 2 Share');
    });
  });

  describe('updateSharedLink', () => {
    test('should update the existing shared link with new messages', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const oldShareId = `share_${nanoid()}`;

      // Create initial messages
      const initialMessages = await Message.create([
        {
          messageId: `msg_1`,
          conversationId,
          user: userId,
          text: 'Initial message',
          isCreatedByUser: true,
        },
      ]);

      // Create shared link
      await SharedLink.create({
        shareId: oldShareId,
        conversationId,
        user: userId,
        messages: initialMessages.map((m) => m._id),
      });

      // Add new message
      await Message.create({
        messageId: `msg_2`,
        conversationId,
        user: userId,
        text: 'New message',
        isCreatedByUser: false,
      });

      const result = await shareMethods.updateSharedLink(userId, oldShareId);

      expect(result._id).toBeDefined();
      expect(result.shareId).toBe(oldShareId);
      expect(result.conversationId).toBe(conversationId);

      // Verify updated share
      const updatedShare = await SharedLink.findOne({ shareId: result.shareId }).populate(
        'messages',
      );
      expect(updatedShare?.messages).toHaveLength(2);
    });

    test('should preserve stale expiration when updating without an expiration decision', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const expiresAt = new Date('2030-01-01T00:00:00.000Z');

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [],
        expiredAt: expiresAt,
      });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Retained no longer applies',
        isCreatedByUser: true,
      });

      const result = await shareMethods.updateSharedLink(userId, shareId);
      const updatedShare = await SharedLink.findOne({ shareId: result.shareId }).lean();

      expect(updatedShare?.expiredAt?.toISOString()).toBe(expiresAt.toISOString());
    });

    test('should clear stale expiration when updating with null expiration', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const expiresAt = new Date('2030-01-01T00:00:00.000Z');

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [],
        expiredAt: expiresAt,
      });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Retained no longer applies',
        isCreatedByUser: true,
      });

      const result = await shareMethods.updateSharedLink(userId, shareId, undefined, null);
      const updatedShare = await SharedLink.findOne({ shareId: result.shareId }).lean();

      expect(updatedShare?.expiredAt).toBeUndefined();
    });

    test('should throw error if share not found', async () => {
      await expect(shareMethods.updateSharedLink('user123', 'non_existent')).rejects.toThrow(
        'Share not found',
      );
    });

    test('should throw error with missing parameters', async () => {
      await expect(shareMethods.updateSharedLink('', 'share123')).rejects.toThrow(
        'Missing required parameters',
      );
    });

    test('should reject a refresh target that is not in the current conversation', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      await SharedLink.create({ shareId, conversationId, user: userId, messages: [] });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Current message',
        isCreatedByUser: true,
      });

      await expect(
        shareMethods.updateSharedLink(userId, shareId, 'missing-message'),
      ).rejects.toMatchObject({
        code: 'TARGET_MESSAGE_NOT_FOUND',
        message: 'Target message not found',
      });
      expect(await SharedLink.findOne({ shareId })).not.toBeNull();
    });

    test('does not error-log expected refresh target rejections', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);
      await SharedLink.create({ shareId, conversationId, user: userId, messages: [] });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Current message',
        isCreatedByUser: true,
      });

      try {
        await expect(
          shareMethods.updateSharedLink(userId, shareId, 'missing-message'),
        ).rejects.toMatchObject({ code: 'TARGET_MESSAGE_NOT_FOUND' });
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });

    test('should only update with messages from the same user', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const otherUserId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;

      // Create initial share
      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [],
      });

      // Add messages from different users
      await Message.create([
        {
          messageId: `msg_1`,
          conversationId,
          user: userId,
          text: 'User message',
          isCreatedByUser: true,
        },
        {
          messageId: `msg_2`,
          conversationId,
          user: otherUserId,
          text: 'Other user message',
          isCreatedByUser: true,
        },
      ]);

      const result = await shareMethods.updateSharedLink(userId, shareId);

      const updatedShare = await SharedLink.findOne({ shareId: result.shareId }).populate(
        'messages',
      );
      expect(updatedShare?.messages).toHaveLength(1);
      expect((updatedShare?.messages?.[0] as unknown as t.IMessage | undefined)?.text).toBe(
        'User message',
      );
    });

    test('should update branch target to the latest refreshed message', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const rootMessageId = `msg_${nanoid()}`;
      const oldAnswerId = `msg_${nanoid()}`;
      const rerunPromptId = `msg_${nanoid()}`;
      const rerunAnswerId = `msg_${nanoid()}`;

      await Conversation.create({
        conversationId,
        title: 'Analysis Conversation',
        user: userId,
      });

      const initialMessages = await Message.create([
        {
          messageId: rootMessageId,
          conversationId,
          user: userId,
          text: 'Analyze February 2023 to October 2025',
          isCreatedByUser: true,
          parentMessageId: NO_PARENT,
        },
        {
          messageId: oldAnswerId,
          conversationId,
          user: userId,
          text: 'Old analysis result',
          isCreatedByUser: false,
          parentMessageId: rootMessageId,
        },
      ]);

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: initialMessages.map((message) => message._id),
        targetMessageId: oldAnswerId,
      });

      await Message.create([
        {
          messageId: rerunPromptId,
          conversationId,
          user: userId,
          text: 'Rerun for March 2023 to January 2026',
          isCreatedByUser: true,
          parentMessageId: oldAnswerId,
        },
        {
          messageId: rerunAnswerId,
          conversationId,
          user: userId,
          text: 'Updated analysis result',
          isCreatedByUser: false,
          parentMessageId: rerunPromptId,
        },
      ]);

      const result = await shareMethods.updateSharedLink(userId, shareId, rerunAnswerId);
      const updatedShare = await SharedLink.findOne({ shareId: result.shareId }).populate(
        'messages',
      );
      const sharedMessages = await shareMethods.getSharedMessages(result.shareId);

      expect(result.shareId).toBe(shareId);
      expect(result.targetMessageId).toBe(rerunAnswerId);
      expect(updatedShare?.targetMessageId).toBe(rerunAnswerId);
      expect(updatedShare?.messages).toHaveLength(4);
      expect(sharedMessages?.messages.map((message) => message.text)).toEqual([
        'Analyze February 2023 to October 2025',
        'Old analysis result',
        'Rerun for March 2023 to January 2026',
        'Updated analysis result',
      ]);
    });

    test('should preserve existing branch target when refresh has no target override', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const targetMessageId = `msg_${nanoid()}`;

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [],
        targetMessageId,
      });
      await Message.create({
        messageId: targetMessageId,
        conversationId,
        user: userId,
        text: 'Existing target',
        isCreatedByUser: true,
        parentMessageId: NO_PARENT,
      });

      const result = await shareMethods.updateSharedLink(userId, shareId);
      const updatedShare = await SharedLink.findOne({ shareId: result.shareId });

      expect(result.targetMessageId).toBe(targetMessageId);
      expect(updatedShare?.targetMessageId).toBe(targetMessageId);
    });

    test('should publish turns added since the last share when no target override is given', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const rootMessageId = `msg_${nanoid()}`;
      const sharedAnswerId = `msg_${nanoid()}`;
      const laterPromptId = `msg_${nanoid()}`;
      const laterAnswerId = `msg_${nanoid()}`;

      await Conversation.create({ conversationId, title: 'Ongoing', user: userId });
      const initialMessages = await Message.create([
        {
          messageId: rootMessageId,
          conversationId,
          user: userId,
          text: 'First question',
          isCreatedByUser: true,
          parentMessageId: NO_PARENT,
        },
        {
          messageId: sharedAnswerId,
          conversationId,
          user: userId,
          text: 'First answer',
          isCreatedByUser: false,
          parentMessageId: rootMessageId,
        },
      ]);

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: initialMessages.map((message) => message._id),
        targetMessageId: sharedAnswerId,
      });

      await Message.create([
        {
          messageId: laterPromptId,
          conversationId,
          user: userId,
          text: 'Follow-up question',
          isCreatedByUser: true,
          parentMessageId: sharedAnswerId,
        },
        {
          messageId: laterAnswerId,
          conversationId,
          user: userId,
          text: 'Follow-up answer',
          isCreatedByUser: false,
          parentMessageId: laterPromptId,
        },
      ]);

      const result = await shareMethods.updateSharedLink(userId, shareId);
      const sharedMessages = await shareMethods.getSharedMessages(result.shareId);

      expect(result.shareId).toBe(shareId);
      expect(result.targetMessageId).toBe(laterAnswerId);
      expect(sharedMessages?.messages.map((message) => message.text)).toEqual([
        'First question',
        'First answer',
        'Follow-up question',
        'Follow-up answer',
      ]);
    });

    test('should advance to the newest sibling and stay bounded by that level', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const rootMessageId = `msg_${nanoid()}`;
      const olderBranchId = `msg_${nanoid()}`;
      const newerBranchId = `msg_${nanoid()}`;
      const deeperMessageId = `msg_${nanoid()}`;

      await Conversation.create({ conversationId, title: 'Branched', user: userId });
      const rootMessage = await Message.create({
        messageId: rootMessageId,
        conversationId,
        user: userId,
        text: 'Question',
        isCreatedByUser: true,
        parentMessageId: NO_PARENT,
      });

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [rootMessage._id],
        targetMessageId: rootMessageId,
      });

      await Message.create({
        messageId: olderBranchId,
        conversationId,
        user: userId,
        text: 'Discarded regeneration',
        isCreatedByUser: false,
        parentMessageId: rootMessageId,
        createdAt: new Date(Date.now() - 60_000),
      });
      await Message.create({
        messageId: newerBranchId,
        conversationId,
        user: userId,
        text: 'Kept regeneration',
        isCreatedByUser: false,
        parentMessageId: rootMessageId,
        createdAt: new Date(),
      });

      await Message.create({
        messageId: deeperMessageId,
        conversationId,
        user: userId,
        text: 'Reply below the advanced target',
        isCreatedByUser: true,
        parentMessageId: newerBranchId,
      });

      const result = await shareMethods.updateSharedLink(userId, shareId);
      const sharedMessages = await shareMethods.getSharedMessages(result.shareId);
      const texts = sharedMessages?.messages.map((message) => message.text) ?? [];

      // The tail is the deepest descendant, so the reply below the regeneration is included.
      expect(result.targetMessageId).toBe(deeperMessageId);
      expect(texts).toContain('Kept regeneration');
      expect(texts).toContain('Reply below the advanced target');
      // `getMessagesUpToTarget` bounds by level, so the same-level sibling comes along.
      expect(texts).toContain('Discarded regeneration');
    });

    test('should follow the regeneration that replaced the stored target', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const questionId = `msg_${nanoid()}`;
      const sharedAnswerId = `msg_${nanoid()}`;
      const regeneratedAnswerId = `msg_${nanoid()}`;
      const followUpId = `msg_${nanoid()}`;

      await Conversation.create({ conversationId, title: 'Regenerated', user: userId });
      const question = await Message.create({
        messageId: questionId,
        conversationId,
        user: userId,
        text: 'Question',
        isCreatedByUser: true,
        parentMessageId: NO_PARENT,
      });
      const sharedAnswer = await Message.create({
        messageId: sharedAnswerId,
        conversationId,
        user: userId,
        text: 'Shared answer',
        isCreatedByUser: false,
        parentMessageId: questionId,
        createdAt: new Date(Date.now() - 60_000),
      });

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [question._id, sharedAnswer._id],
        targetMessageId: sharedAnswerId,
      });

      // A regeneration lands as a sibling of the shared answer, not as its child.
      await Message.create({
        messageId: regeneratedAnswerId,
        conversationId,
        user: userId,
        text: 'Regenerated answer',
        isCreatedByUser: false,
        parentMessageId: questionId,
        createdAt: new Date(),
      });
      await Message.create({
        messageId: followUpId,
        conversationId,
        user: userId,
        text: 'Turn added after the regeneration',
        isCreatedByUser: true,
        parentMessageId: regeneratedAnswerId,
      });

      const result = await shareMethods.updateSharedLink(userId, shareId);
      const sharedMessages = await shareMethods.getSharedMessages(result.shareId);
      const texts = sharedMessages?.messages.map((message) => message.text) ?? [];

      expect(result.targetMessageId).toBe(followUpId);
      expect(texts).toContain('Regenerated answer');
      expect(texts).toContain('Turn added after the regeneration');
    });

    test('should follow a regeneration further up the shared branch', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const questionId = `msg_${nanoid()}`;
      const answerId = `msg_${nanoid()}`;
      const sharedTailId = `msg_${nanoid()}`;
      const regeneratedAnswerId = `msg_${nanoid()}`;
      const newTailId = `msg_${nanoid()}`;

      await Conversation.create({ conversationId, title: 'Deep regeneration', user: userId });
      const question = await Message.create({
        messageId: questionId,
        conversationId,
        user: userId,
        text: 'Question',
        isCreatedByUser: true,
        parentMessageId: NO_PARENT,
      });
      const answer = await Message.create({
        messageId: answerId,
        conversationId,
        user: userId,
        text: 'Answer',
        isCreatedByUser: false,
        parentMessageId: questionId,
        createdAt: new Date(Date.now() - 120_000),
      });
      const sharedTail = await Message.create({
        messageId: sharedTailId,
        conversationId,
        user: userId,
        text: 'Shared tail',
        isCreatedByUser: true,
        parentMessageId: answerId,
        createdAt: new Date(Date.now() - 90_000),
      });

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [question._id, answer._id, sharedTail._id],
        targetMessageId: sharedTailId,
      });

      // The regeneration replaces the answer above the shared tail, so nothing below
      // the stored target moves: the conversation continues under the replacement.
      await Message.create({
        messageId: regeneratedAnswerId,
        conversationId,
        user: userId,
        text: 'Regenerated answer',
        isCreatedByUser: false,
        parentMessageId: questionId,
        createdAt: new Date(),
      });
      await Message.create({
        messageId: newTailId,
        conversationId,
        user: userId,
        text: 'Turn on the replacement branch',
        isCreatedByUser: true,
        parentMessageId: regeneratedAnswerId,
      });

      const result = await shareMethods.updateSharedLink(userId, shareId);
      const sharedMessages = await shareMethods.getSharedMessages(result.shareId);
      const texts = sharedMessages?.messages.map((message) => message.text) ?? [];

      expect(result.targetMessageId).toBe(newTailId);
      expect(texts).toContain('Turn on the replacement branch');
    });

    test('should not resume down an older sibling branch', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const questionId = `msg_${nanoid()}`;
      const abandonedId = `msg_${nanoid()}`;
      const abandonedFollowUpId = `msg_${nanoid()}`;
      const keptId = `msg_${nanoid()}`;

      await Conversation.create({ conversationId, title: 'Regenerated tail', user: userId });
      const question = await Message.create({
        messageId: questionId,
        conversationId,
        user: userId,
        text: 'Question',
        isCreatedByUser: true,
        parentMessageId: NO_PARENT,
      });
      await Message.create({
        messageId: abandonedId,
        conversationId,
        user: userId,
        text: 'Abandoned answer',
        isCreatedByUser: false,
        parentMessageId: questionId,
        createdAt: new Date(Date.now() - 120_000),
      });
      await Message.create({
        messageId: abandonedFollowUpId,
        conversationId,
        user: userId,
        text: 'Turn on the abandoned branch',
        isCreatedByUser: true,
        parentMessageId: abandonedId,
        createdAt: new Date(Date.now() - 90_000),
      });
      // The shared target is the regeneration itself: newest, and with nothing under it.
      const kept = await Message.create({
        messageId: keptId,
        conversationId,
        user: userId,
        text: 'Kept answer',
        isCreatedByUser: false,
        parentMessageId: questionId,
        createdAt: new Date(),
      });

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [question._id, kept._id],
        targetMessageId: keptId,
      });

      const result = await shareMethods.updateSharedLink(userId, shareId);
      const sharedMessages = await shareMethods.getSharedMessages(result.shareId);
      const texts = sharedMessages?.messages.map((message) => message.text) ?? [];

      expect(result.targetMessageId).toBe(keptId);
      expect(texts).not.toContain('Turn on the abandoned branch');
    });

    test('should not allow user to update shared link they do not own', async () => {
      const ownerUserId = new mongoose.Types.ObjectId().toString();
      const otherUserId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;

      // Create shared link owned by ownerUserId
      await SharedLink.create({
        shareId,
        conversationId,
        user: ownerUserId,
        messages: [],
      });

      // Try to update as a different user
      await expect(shareMethods.updateSharedLink(otherUserId, shareId)).rejects.toThrow(
        'Share not found',
      );

      // Verify the original share still exists and is unchanged
      const originalShare = await SharedLink.findOne({ shareId });
      expect(originalShare).toBeDefined();
      expect(originalShare?.user).toBe(ownerUserId);
    });

    test('runs content preflight before mutating a shared-link record', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const rejection = new Error('blocked by current policy');

      await SharedLink.create({
        shareId,
        conversationId,
        title: 'Protected Share',
        user: userId,
        messages: [],
      });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'PRIVATE-SENTINEL',
        isCreatedByUser: true,
      });

      const preflight = jest.fn(async (snapshot: SharedLinkContentSnapshot) => {
        expect(snapshot.title).toBe('Protected Share');
        expect(snapshot.messages).toHaveLength(1);
        expect(snapshot.messages[0]?.text).toBe('PRIVATE-SENTINEL');
        throw rejection;
      });
      const beforePublish = jest.fn();

      await expect(
        shareMethods.updateSharedLink(
          userId,
          shareId,
          undefined,
          undefined,
          true,
          preflight,
          beforePublish,
        ),
      ).rejects.toBe(rejection);

      expect(preflight).toHaveBeenCalledTimes(1);
      expect(beforePublish).not.toHaveBeenCalled();
      expect(await SharedLink.countDocuments({ conversationId })).toBe(1);
      const untouched = await SharedLink.findOne({ shareId }).lean();
      expect(untouched?.messages).toHaveLength(0);
    });

    test('runs content preflight before the before-publish mutation', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      await SharedLink.create({
        shareId,
        conversationId,
        title: 'Protected Share',
        user: userId,
        messages: [],
      });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Safe message',
        isCreatedByUser: true,
      });
      const order: string[] = [];
      const preflight = jest.fn(async () => {
        order.push('preflight');
      });
      const beforePublish = jest.fn(async () => {
        order.push('beforePublish');
      });

      await shareMethods.updateSharedLink(
        userId,
        shareId,
        undefined,
        undefined,
        true,
        preflight,
        beforePublish,
      );

      expect(order).toEqual(['preflight', 'beforePublish']);
    });

    test('preflights only messages selected by the stored branch target', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const rootMessageId = `msg_${nanoid()}`;
      const targetMessageId = `msg_${nanoid()}`;
      const siblingMessageId = `msg_${nanoid()}`;
      const targetCreatedAt = Date.now();

      await SharedLink.create({
        shareId,
        conversationId,
        title: 'Branched Share',
        user: userId,
        messages: [],
        targetMessageId,
      });
      await Message.create([
        {
          messageId: rootMessageId,
          conversationId,
          user: userId,
          text: 'Root prompt',
          isCreatedByUser: true,
          parentMessageId: NO_PARENT,
          createdAt: new Date(targetCreatedAt - 3000),
        },
        {
          messageId: targetMessageId,
          conversationId,
          user: userId,
          text: 'Selected answer',
          isCreatedByUser: false,
          parentMessageId: rootMessageId,
          createdAt: new Date(targetCreatedAt),
        },
        {
          messageId: siblingMessageId,
          conversationId,
          user: userId,
          text: 'Sibling answer',
          isCreatedByUser: false,
          parentMessageId: rootMessageId,
          createdAt: new Date(targetCreatedAt - 2000),
        },
        {
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId,
          text: 'Unselected sibling branch tail',
          isCreatedByUser: true,
          parentMessageId: siblingMessageId,
          createdAt: new Date(targetCreatedAt - 1000),
        },
      ]);

      const preflight = jest.fn(async (snapshot: SharedLinkContentSnapshot) => {
        expect(snapshot.messages).toHaveLength(3);
        expect(snapshot.messages.map((message) => message.text)).toEqual(
          expect.arrayContaining(['Root prompt', 'Selected answer', 'Sibling answer']),
        );
        expect(snapshot.messages.map((message) => message.text)).not.toContain(
          'Unselected sibling branch tail',
        );
      });

      const result = await shareMethods.updateSharedLink(
        userId,
        shareId,
        undefined,
        undefined,
        true,
        preflight,
      );
      const storedShare = await SharedLink.findOne({ shareId: result.shareId }).lean();

      expect(preflight).toHaveBeenCalledTimes(1);
      expect(result.targetMessageId).toBe(targetMessageId);
      expect(storedShare?.messages).toHaveLength(4);
    });
  });

  describe('deleteSharedLink', () => {
    test('should delete shared link', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const shareId = `share_${nanoid()}`;

      await SharedLink.create({
        shareId,
        conversationId: 'conv123',
        user: userId,
      });

      const result = await shareMethods.deleteSharedLink(userId, shareId);

      expect(result).toBeDefined();
      expect(result?.success).toBe(true);
      expect(result?.shareId).toBe(shareId);

      // Verify deletion
      const deletedShare = await SharedLink.findOne({ shareId });
      expect(deletedShare).toBeNull();
    });

    test('should return null if share not found', async () => {
      const result = await shareMethods.deleteSharedLink('user123', 'non_existent');
      expect(result).toBeNull();
    });

    test('should not delete share from different user', async () => {
      const userId1 = new mongoose.Types.ObjectId().toString();
      const userId2 = new mongoose.Types.ObjectId().toString();
      const shareId = `share_${nanoid()}`;

      await SharedLink.create({
        shareId,
        conversationId: 'conv123',
        user: userId1,
      });

      const result = await shareMethods.deleteSharedLink(userId2, shareId);
      expect(result).toBeNull();

      // Verify share still exists
      const share = await SharedLink.findOne({ shareId });
      expect(share).toBeDefined();
    });

    test('should handle missing parameters for deleteSharedLink', async () => {
      await expect(shareMethods.deleteSharedLink('', 'share123')).rejects.toThrow(
        'Missing required parameters',
      );

      await expect(shareMethods.deleteSharedLink('user123', '')).rejects.toThrow(
        'Missing required parameters',
      );
    });
  });

  describe('getSharedLink', () => {
    test('should retrieve existing shared link', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
      });

      const result = await shareMethods.getSharedLink(userId, conversationId);

      expect(result._id).toBeDefined();
      expect(result.success).toBe(true);
      expect(result.shareId).toBe(shareId);
    });

    test('should return null shareId if not found', async () => {
      const result = await shareMethods.getSharedLink('user123', 'conv123');

      expect(result.success).toBe(false);
      expect(result.shareId).toBeNull();
    });

    test('should return null shareId for expired shares', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;

      await SharedLink.create({
        shareId: 'share123',
        conversationId,
        user: userId,
        expiredAt: new Date(Date.now() - 60 * 60 * 1000),
      });

      const result = await shareMethods.getSharedLink(userId, conversationId);

      expect(result.success).toBe(false);
      expect(result.shareId).toBeNull();
    });

    test('should not return share from different user', async () => {
      const userId1 = new mongoose.Types.ObjectId().toString();
      const userId2 = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;

      await SharedLink.create({
        shareId: 'share123',
        conversationId,
        user: userId1,
      });

      const result = await shareMethods.getSharedLink(userId2, conversationId);

      expect(result.success).toBe(false);
      expect(result.shareId).toBeNull();
    });

    test('should handle missing parameters for getSharedLink', async () => {
      await expect(shareMethods.getSharedLink('', 'conv123')).rejects.toThrow(
        'Missing required parameters',
      );

      await expect(shareMethods.getSharedLink('user123', '')).rejects.toThrow(
        'Missing required parameters',
      );
    });
  });

  describe('deleteAllSharedLinks', () => {
    test('should delete all shared links for a user', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const otherUserId = new mongoose.Types.ObjectId().toString();

      // Create shares for different users
      await SharedLink.create([
        { shareId: 'share1', conversationId: 'conv1', user: userId },
        { shareId: 'share2', conversationId: 'conv2', user: userId },
        { shareId: 'share3', conversationId: 'conv3', user: otherUserId },
      ]);

      const result = await shareMethods.deleteAllSharedLinks(userId);

      expect(result.deletedCount).toBe(2);
      expect(result.message).toContain('successfully');

      // Verify only user's shares were deleted
      const remainingShares = await SharedLink.find({});
      expect(remainingShares).toHaveLength(1);
      expect(remainingShares[0].user).toBe(otherUserId);
    });

    test('should handle when no shares exist', async () => {
      const result = await shareMethods.deleteAllSharedLinks('user123');

      expect(result.deletedCount).toBe(0);
      expect(result.message).toContain('successfully');
    });

    test('should only delete shares belonging to the specified user', async () => {
      const userId1 = new mongoose.Types.ObjectId().toString();
      const userId2 = new mongoose.Types.ObjectId().toString();
      const userId3 = new mongoose.Types.ObjectId().toString();

      // Create multiple shares for different users
      await SharedLink.create([
        { shareId: 'share1', conversationId: 'conv1', user: userId1 },
        { shareId: 'share2', conversationId: 'conv2', user: userId1 },
        { shareId: 'share3', conversationId: 'conv3', user: userId2 },
        { shareId: 'share4', conversationId: 'conv4', user: userId2 },
        { shareId: 'share5', conversationId: 'conv5', user: userId3 },
      ]);

      // Delete all shares for userId1
      const result = await shareMethods.deleteAllSharedLinks(userId1);
      expect(result.deletedCount).toBe(2);

      // Verify shares for other users still exist
      const remainingShares = await SharedLink.find({});
      expect(remainingShares).toHaveLength(3);
      expect(remainingShares.every((share) => share.user !== userId1)).toBe(true);

      // Verify specific users' shares remain
      const user2Shares = await SharedLink.find({ user: userId2 });
      expect(user2Shares).toHaveLength(2);

      const user3Shares = await SharedLink.find({ user: userId3 });
      expect(user3Shares).toHaveLength(1);
    });
  });

  describe('deleteConvoSharedLink', () => {
    test('should delete all shared links for a specific conversation', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId1 = 'conv-to-delete';
      const conversationId2 = 'conv-to-keep';

      await SharedLink.create([
        { shareId: 'share1', conversationId: conversationId1, user: userId },
        { shareId: 'share2', conversationId: conversationId1, user: userId },
        { shareId: 'share3', conversationId: conversationId2, user: userId },
      ]);

      const result = await shareMethods.deleteConvoSharedLink(userId, conversationId1);

      expect(result.deletedCount).toBe(2);
      expect(result.message).toContain('successfully');

      const remainingShares = await SharedLink.find({});
      expect(remainingShares).toHaveLength(1);
      expect(remainingShares[0].conversationId).toBe(conversationId2);
    });

    test('should only delete shares for the specified user and conversation', async () => {
      const userId1 = new mongoose.Types.ObjectId().toString();
      const userId2 = new mongoose.Types.ObjectId().toString();
      const conversationId = 'shared-conv';

      await SharedLink.create([
        { shareId: 'share1', conversationId, user: userId1 },
        { shareId: 'share2', conversationId, user: userId2 },
        { shareId: 'share3', conversationId: 'other-conv', user: userId1 },
      ]);

      const result = await shareMethods.deleteConvoSharedLink(userId1, conversationId);

      expect(result.deletedCount).toBe(1);

      const remainingShares = await SharedLink.find({});
      expect(remainingShares).toHaveLength(2);
      expect(
        remainingShares.some((s) => s.user === userId2 && s.conversationId === conversationId),
      ).toBe(true);
      expect(
        remainingShares.some((s) => s.user === userId1 && s.conversationId === 'other-conv'),
      ).toBe(true);
    });

    test('should handle when no shares exist for the conversation', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = 'nonexistent-conv';

      const result = await shareMethods.deleteConvoSharedLink(userId, conversationId);

      expect(result.deletedCount).toBe(0);
      expect(result.message).toContain('successfully');
    });

    test('should throw error when userId is missing', async () => {
      await expect(shareMethods.deleteConvoSharedLink('', 'conv123')).rejects.toThrow(
        'Missing required parameters',
      );
    });

    test('should throw error when conversationId is missing', async () => {
      await expect(shareMethods.deleteConvoSharedLink('user123', '')).rejects.toThrow(
        'Missing required parameters',
      );
    });

    test('should delete multiple shared links for same conversation', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = 'conv-with-many-shares';

      await SharedLink.create([
        { shareId: 'share1', conversationId, user: userId },
        {
          shareId: 'share2',
          conversationId,
          user: userId,
          targetMessageId: 'msg1',
        },
        {
          shareId: 'share3',
          conversationId,
          user: userId,
          targetMessageId: 'msg2',
        },
        { shareId: 'share4', conversationId, user: userId },
      ]);

      const result = await shareMethods.deleteConvoSharedLink(userId, conversationId);

      expect(result.deletedCount).toBe(4);

      const remainingShares = await SharedLink.find({ conversationId, user: userId });
      expect(remainingShares).toHaveLength(0);
    });
  });

  describe('Edge Cases and Error Handling', () => {
    test('should handle conversation with special characters in ID', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = 'conv|with|pipes';

      await Conversation.create({
        conversationId,
        title: 'Special Conversation',
        user: userId,
      });

      // Create a message so we can create a share
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Test message',
        isCreatedByUser: true,
      });

      const result = await shareMethods.createSharedLink(userId, conversationId);

      expect(result).toBeDefined();
      expect(result.conversationId).toBe(conversationId);
    });

    test('anonymizes historical Assistant model IDs', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;

      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Assistant message',
        isCreatedByUser: false,
        model: 'asst_123456',
      });

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [message._id],
      });

      const result = await shareMethods.getSharedMessages(shareId);

      expect(result?.messages[0].model).toMatch(/^a_/); // Should be anonymized
    });

    test('should handle concurrent operations', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationIds = Array.from({ length: 5 }, () => `conv_${nanoid()}`);

      // Create conversations and messages
      await Promise.all(
        conversationIds.map(async (id) => {
          await Conversation.create({
            conversationId: id,
            title: `Conversation ${id}`,
            user: userId,
          });
          // Create a message for each conversation
          await Message.create({
            messageId: `msg_${nanoid()}`,
            conversationId: id,
            user: userId,
            text: `Message for ${id}`,
            isCreatedByUser: true,
          });
        }),
      );

      // Concurrent share creation
      const createPromises = conversationIds.map((id) => shareMethods.createSharedLink(userId, id));

      const results = await Promise.all(createPromises);

      expect(results).toHaveLength(5);
      results.forEach((result, index) => {
        expect(result.shareId).toBeDefined();
        expect(result.conversationId).toBe(conversationIds[index]);
      });
    });

    test('should handle database errors gracefully', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;

      // Create conversation and message first
      await Conversation.create({
        conversationId,
        title: 'Test Conversation',
        user: userId,
      });

      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Test message',
        isCreatedByUser: true,
      });

      // Mock a database error
      const originalCreate = SharedLink.create;
      SharedLink.create = jest.fn().mockRejectedValue(new Error('Database error'));

      await expect(shareMethods.createSharedLink(userId, conversationId)).rejects.toThrow(
        'Error creating shared link',
      );

      SharedLink.create = originalCreate;
    });
  });

  describe('Anonymization', () => {
    beforeEach(() => {
      // Ensure any mocks are restored before each test
      jest.restoreAllMocks();
    });

    test('should consistently anonymize IDs', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;
      const messageId1 = `msg_${nanoid()}`;
      const messageId2 = `msg_${nanoid()}`;

      const messages = await Message.create([
        {
          messageId: messageId1,
          conversationId,
          user: userId,
          text: 'First message',
          isCreatedByUser: true,
          parentMessageId: NO_PARENT,
        },
        {
          messageId: messageId2,
          conversationId,
          user: userId,
          text: 'Second message',
          isCreatedByUser: false,
          parentMessageId: messageId1, // Reference to first message
        },
      ]);

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: messages.map((m) => m._id),
      });

      const result = await shareMethods.getSharedMessages(shareId);

      // Check that anonymization is consistent within the same result
      expect(result?.messages).toHaveLength(2);

      // The second message's parentMessageId should match the first message's anonymized ID
      expect(result?.messages[1].parentMessageId).toBe(result?.messages[0].messageId);

      // Both messages should have the same anonymized conversationId
      expect(result?.messages[0].conversationId).toBe(result?.conversationId);
      expect(result?.messages[1].conversationId).toBe(result?.conversationId);
    });

    test('does not correlate the same private conversation across separate links', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const firstShareId = `share_${nanoid()}`;
      const secondShareId = `share_${nanoid()}`;
      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Same private conversation',
        isCreatedByUser: true,
        parentMessageId: NO_PARENT,
      });
      await SharedLink.create([
        {
          shareId: firstShareId,
          conversationId,
          user: userId,
          messages: [message._id],
        },
        {
          shareId: secondShareId,
          conversationId,
          user: userId,
          messages: [message._id],
        },
      ]);

      const first = await shareMethods.getSharedMessages(firstShareId);
      const second = await shareMethods.getSharedMessages(secondShareId);

      expect(first?.conversationId).not.toBe(second?.conversationId);
    });

    test('should handle NO_PARENT constant correctly', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      const shareId = `share_${nanoid()}`;

      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'Root message',
        isCreatedByUser: true,
        parentMessageId: NO_PARENT,
      });

      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [message._id],
      });

      const result = await shareMethods.getSharedMessages(shareId);

      expect(result?.messages[0].parentMessageId).toBe(NO_PARENT);
    });
  });

  describe('file snapshots', () => {
    const seedConversation = async (userId: string, conversationId: string) => {
      await Conversation.create({ conversationId, title: 'Files Convo', user: userId });
    };

    const createFile = async (
      userId: string,
      overrides: Partial<t.IMongoFile> = {},
    ): Promise<string> => {
      const file_id = `file_${nanoid()}`;
      await File.create({
        user: userId,
        file_id,
        filename: 'report.pdf',
        filepath: `/uploads/${userId}/${file_id}`,
        type: 'application/pdf',
        bytes: 1024,
        source: 'local',
        ...overrides,
      });
      return file_id;
    };

    test('createSharedLink captures snapshots from message files and attachments', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);

      const imageId = await createFile(userId, {
        type: 'image/png',
        filename: 'pic.png',
        filepath: `/images/${userId}/pic.png`,
        width: 100,
        height: 80,
      });
      const docId = await createFile(userId);
      const sourceDispatchedAt = 1_725_000_000_000;
      await File.updateOne(
        { file_id: docId },
        { $set: { 'metadata.sourceDispatchedAt': sourceDispatchedAt } },
      );

      await Message.create([
        {
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId,
          text: 'with image',
          isCreatedByUser: true,
          files: [{ file_id: imageId, type: 'image/png', filepath: `/images/${userId}/pic.png` }],
        },
        {
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId,
          text: 'with attachment',
          isCreatedByUser: false,
          attachments: [{ file_id: docId, type: 'application/pdf' }],
        },
      ]);

      const result = await shareMethods.createSharedLink(userId, conversationId);
      const saved = await SharedLink.findOne({ shareId: result.shareId }).lean();

      expect(saved?.fileSnapshots).toHaveLength(2);
      const byId = new Map(saved?.fileSnapshots?.map((s) => [s.file_id, s]));
      expect(byId.get(imageId)?.source).toBe('local');
      expect(byId.get(imageId)?.storageKey).toBeUndefined();
      expect(byId.get(docId)?.filename).toBe('report.pdf');
      expect(byId.get(docId)?.filepath).toBe(`/uploads/${userId}/${docId}`);
      expect(byId.get(docId)?.sourceDispatchedAt).toBe(sourceDispatchedAt);
    });

    test.each([true, false])(
      'pictures an agent looked at are shared only together with files (%s)',
      async (snapshotFiles) => {
        const userId = new mongoose.Types.ObjectId().toString();
        const conversationId = `conv_${nanoid()}`;
        await seedConversation(userId, conversationId);
        const filepath = `/images/${userId}/after.png`;
        const viewedId = await createFile(userId, {
          type: 'image/png',
          context: FileContext.viewed_image,
          filename: 'after.png',
          filepath,
        });
        await Message.create({
          messageId: `msg_${nanoid()}`,
          conversationId,
          user: userId,
          text: 'Fixed.',
          isCreatedByUser: false,
          attachments: [
            { file_id: viewedId, type: 'image/png', filepath, viewed: true, toolCallId: 'call-1' },
          ],
        });

        const { shareId } = await shareMethods.createSharedLink(
          userId,
          conversationId,
          undefined,
          undefined,
          snapshotFiles,
        );
        const shared = await shareMethods.getSharedMessages(shareId);
        const attachments = shared?.messages[0].attachments;

        if (!snapshotFiles) {
          expect(attachments).toBeUndefined();
          return;
        }
        expect(attachments).toEqual([expect.objectContaining({ viewed: true })]);
        expect(attachments?.[0].filepath).not.toContain(userId);
      },
    );

    test('createSharedLink with snapshotFiles=false stores no snapshots', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      const docId = await createFile(userId);
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'hi',
        isCreatedByUser: true,
        files: [{ file_id: docId }],
      });

      const result = await shareMethods.createSharedLink(
        userId,
        conversationId,
        undefined,
        undefined,
        false,
      );
      const saved = await SharedLink.findOne({ shareId: result.shareId }).lean();
      expect(saved?.fileSnapshots).toBeUndefined();
    });

    test('snapshots skip non-streamable sources and missing file records', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);

      const remoteId = await createFile(userId, { source: 'openai' });
      const ghostId = `file_${nanoid()}`; // referenced but no File doc

      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'hi',
        isCreatedByUser: true,
        files: [{ file_id: remoteId }, { file_id: ghostId }],
      });

      const result = await shareMethods.createSharedLink(userId, conversationId);
      const saved = await SharedLink.findOne({ shareId: result.shareId }).lean();
      expect(saved?.fileSnapshots ?? []).toHaveLength(0);
    });

    test('getSharedMessages rewrites snapshotted file URLs to the share route', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      const docId = await createFile(userId);

      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [
          {
            file_id: docId,
            type: 'application/pdf',
            filepath: `/uploads/${userId}/${docId}`,
            preview: `/previews/${userId}/${docId}`,
            uri: `https://files.example.test/${userId}/${docId}`,
            url: `https://cdn.example.test/${userId}/${docId}`,
          },
        ],
      });

      const { shareId } = await shareMethods.createSharedLink(userId, conversationId);
      const result = await shareMethods.getSharedMessages(shareId);

      const file = (result?.messages[0].files?.[0] ?? {}) as Record<string, unknown>;
      const sharedRoute = `/api/share/${shareId}/files/${docId}`;
      expect(file).toMatchObject({
        filepath: sharedRoute,
        preview: sharedRoute,
        uri: sharedRoute,
        url: sharedRoute,
      });
      expect(JSON.stringify(file)).not.toContain(userId);
    });

    test('getSharedMessages neutralizes URLs for non-snapshotted files', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      const remoteId = await createFile(userId, { source: 'openai' });
      const originalPath = `/uploads/${userId}/${remoteId}`;

      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [
          {
            file_id: remoteId,
            filepath: originalPath,
            preview: `${originalPath}/preview`,
            uri: `https://files.example.test/${userId}/${remoteId}`,
            url: `https://cdn.example.test/${userId}/${remoteId}`,
          },
        ],
      });

      const { shareId } = await shareMethods.createSharedLink(userId, conversationId);
      const result = await shareMethods.getSharedMessages(shareId);
      const file = (result?.messages[0].files?.[0] ?? {}) as Record<string, unknown>;
      // Non-snapshotted (non-streamable source): original URL must not leak.
      expect(file.filepath).toBeUndefined();
      expect(file.preview).toBeUndefined();
      expect(file.uri).toBeUndefined();
      expect(file.url).toBeUndefined();
      expect(JSON.stringify(file)).not.toContain(userId);
    });

    test('updateSharedLink recomputes snapshots from current messages', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'no files yet',
        isCreatedByUser: true,
      });

      const created = await shareMethods.createSharedLink(userId, conversationId);
      let saved = await SharedLink.findOne({ shareId: created.shareId }).lean();
      expect(saved?.fileSnapshots ?? []).toHaveLength(0);

      const docId = await createFile(userId);
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'now with a file',
        isCreatedByUser: false,
        files: [{ file_id: docId }],
      });

      const updated = await shareMethods.updateSharedLink(userId, created.shareId);
      saved = await SharedLink.findOne({ shareId: updated.shareId }).lean();
      expect(saved?.fileSnapshots).toHaveLength(1);
      expect(saved?.fileSnapshots?.[0].file_id).toBe(docId);
    });

    test('getSharedLinkFile returns the entry, null for unknown files', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      const docId = await createFile(userId);
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [{ file_id: docId }],
      });

      const { shareId } = await shareMethods.createSharedLink(userId, conversationId);

      const found = await shareMethods.getSharedLinkFile(shareId, docId);
      expect(found.file?.file_id).toBe(docId);
      expect(found.hasSnapshots).toBe(true);

      const missing = await shareMethods.getSharedLinkFile(shareId, 'file_does_not_exist');
      expect(missing.file).toBeNull();
      expect(missing.hasSnapshots).toBe(true);
    });

    test('backfillSharedLinkFiles populates a legacy share missing snapshots', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      const docId = await createFile(userId);
      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [{ file_id: docId }],
      });

      const shareId = `share_${nanoid()}`;
      // legacy share: no fileSnapshots
      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [message._id],
      });

      const before = await shareMethods.getSharedLinkFile(shareId, docId);
      expect(before.file).toBeNull();
      expect(before.hasSnapshots).toBe(false);

      const backfilled = await shareMethods.backfillSharedLinkFiles(shareId, docId);
      expect((backfilled as t.SharedFileSnapshot)?.file_id).toBe(docId);

      const saved = await SharedLink.findOne({ shareId }).lean();
      expect(saved?.fileSnapshots).toHaveLength(1);
    });

    test('does not snapshot a file owned by another user', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const otherUserId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      // File belongs to another user but is referenced in the sharer's message.
      const victimId = await createFile(otherUserId);

      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'borrowed file id',
        isCreatedByUser: true,
        files: [{ file_id: victimId }],
      });

      const result = await shareMethods.createSharedLink(userId, conversationId);
      const saved = await SharedLink.findOne({ shareId: result.shareId }).lean();
      expect(saved?.fileSnapshots ?? []).toHaveLength(0);
    });

    test('getSharedMessages strips files when the admin feature is disabled', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      const docId = await createFile(userId);
      const originalPath = `/uploads/${userId}/${docId}`;
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [{ file_id: docId, filepath: originalPath }],
      });

      const { shareId } = await shareMethods.createSharedLink(userId, conversationId);
      const result = await shareMethods.getSharedMessages(shareId, undefined, {
        snapshotFiles: false,
      });
      // Files are stripped entirely, not just left unrewritten — no owner path leaks.
      expect(result?.messages[0].files).toBeUndefined();
    });

    test('createSharedLink with snapshotFiles=false strips files and skips snapshots', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      const docId = await createFile(userId);
      const originalPath = `/uploads/${userId}/${docId}`;
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'doc with file',
        isCreatedByUser: true,
        files: [{ file_id: docId, type: 'image/png', filepath: originalPath }],
      });

      // User opts out of sharing files for this link.
      const { shareId } = await shareMethods.createSharedLink(
        userId,
        conversationId,
        undefined,
        undefined,
        false,
      );

      const saved = await SharedLink.findOne({ shareId }).lean();
      expect(saved?.snapshotFiles).toBe(false);
      expect(saved?.fileSnapshots).toBeUndefined();

      // Even with the admin feature on, an opted-out link shows no files and is not
      // backfilled on read (the prior bug: original paths leaked / snapshots re-created).
      const result = await shareMethods.getSharedMessages(shareId, undefined, {
        snapshotFiles: true,
      });
      expect(result?.messages[0].files).toBeUndefined();

      const after = await SharedLink.findOne({ shareId }).lean();
      expect(after?.fileSnapshots).toBeUndefined();
    });

    test('getSharedLink surfaces the per-link snapshotFiles choice', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'hi',
        isCreatedByUser: true,
      });

      await shareMethods.createSharedLink(userId, conversationId, undefined, undefined, false);
      const link = await shareMethods.getSharedLink(userId, conversationId);
      expect(link.snapshotFiles).toBe(false);
    });

    test('getSharedMessages backfills and rewrites a legacy share on read', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      const docId = await createFile(userId);
      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [{ file_id: docId, filepath: `/uploads/${userId}/${docId}` }],
      });

      const shareId = `share_${nanoid()}`;
      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [message._id],
      });

      const published = await SharedLink.findOne({ shareId }).lean();

      const result = await shareMethods.getSharedMessages(shareId);
      const file = (result?.messages[0].files?.[0] ?? {}) as Record<string, unknown>;
      expect(file.filepath).toBe(`/api/share/${shareId}/files/${docId}`);

      // snapshot persisted by the lazy backfill
      const saved = await SharedLink.findOne({ shareId }).lean();
      expect(saved?.fileSnapshots).toHaveLength(1);
      // The migration must not look like a republish: `updatedAt` is the revision a
      // viewer's fork is validated against.
      expect(saved?.updatedAt?.getTime()).toBe(published?.updatedAt?.getTime());
      expect(result?.updatedAt?.getTime()).toBe(published?.updatedAt?.getTime());
    });

    test('enriches delivery metadata in existing revision-matching snapshots', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      const docId = await createFile(userId, { llmDeliveryPath: 'text' });
      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: '',
        isCreatedByUser: false,
        content: [
          {
            type: 'steer',
            steerId: 'legacy-steer',
            steer: 'read this',
            files: [{ file_id: docId, filename: 'report.pdf', type: 'application/pdf' }],
          },
        ],
      });
      const shareId = `share_${nanoid()}`;
      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [message._id],
        fileSnapshots: [
          {
            file_id: docId,
            source: 'local',
            filepath: `/uploads/${userId}/${docId}`,
            filename: 'report.pdf',
            type: 'application/pdf',
            bytes: 1024,
          },
        ],
      });
      const published = await SharedLink.findOne({ shareId }).lean();

      await expect(
        shareMethods.getSharedMessages(shareId, undefined, {
          preflight: async () => {
            throw new Error('policy rejected');
          },
        }),
      ).rejects.toThrow('policy rejected');
      const afterRejectedPreflight = await SharedLink.findOne({ shareId }).lean();
      expect(afterRejectedPreflight?.fileSnapshots?.[0].llmDeliveryPath).toBeUndefined();

      const result = await shareMethods.getSharedMessages(shareId);
      const content = result?.messages[0].content as Array<Record<string, unknown>>;
      const file = (content[0].files as Array<Record<string, unknown>>)[0];
      expect(file.llmDeliveryPath).toBe('text');

      const saved = await SharedLink.findOne({ shareId }).lean();
      expect(saved?.fileSnapshots?.[0].llmDeliveryPath).toBe('text');
      expect(saved?.updatedAt?.getTime()).toBe(published?.updatedAt?.getTime());
      const find = jest.spyOn(File, 'find');
      await shareMethods.getSharedMessages(shareId);
      expect(find).toHaveBeenCalledTimes(1);
      expect(find).toHaveBeenCalledWith(expect.objectContaining({ trashedAt: { $ne: null } }));
      find.mockRestore();

      await SharedLink.updateOne({ shareId }, { $unset: { 'fileSnapshots.0.llmDeliveryPath': 1 } });
      await shareMethods.getSharedMessages(shareId, undefined, {
        preflight: async () => {
          await SharedLink.updateOne({ shareId }, { $set: { fileSnapshots: [] } });
        },
      });
      const republished = await SharedLink.findOne({ shareId }).lean();
      expect(republished?.fileSnapshots).toEqual([]);
    });

    test('does not enrich an existing snapshot after its file revision changes', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      const docId = await createFile(userId, {
        llmDeliveryPath: 'text',
        previewRevision: 'current-revision',
      });
      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'legacy file',
        isCreatedByUser: true,
        files: [{ file_id: docId, filename: 'report.pdf', type: 'application/pdf' }],
      });
      const shareId = `share_${nanoid()}`;
      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [message._id],
        fileSnapshots: [
          {
            file_id: docId,
            source: 'local',
            filepath: `/uploads/${userId}/${docId}`,
            filename: 'report.pdf',
            type: 'application/pdf',
            bytes: 1024,
            previewRevision: 'published-revision',
          },
        ],
      });

      const result = await shareMethods.getSharedMessages(shareId);
      expect(result?.messages[0].files?.[0].llmDeliveryPath).toBeUndefined();
      const saved = await SharedLink.findOne({ shareId }).lean();
      expect(saved?.fileSnapshots?.[0].llmDeliveryPath).toBeNull();
      const find = jest.spyOn(File, 'find');
      await shareMethods.getSharedMessages(shareId);
      expect(find).toHaveBeenCalledTimes(1);
      expect(find).toHaveBeenCalledWith(expect.objectContaining({ trashedAt: { $ne: null } }));
      find.mockRestore();
    });

    test('runs public projection preflight before persisting a legacy backfill', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      const docId = await createFile(userId);
      const message = await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [{ file_id: docId, filepath: `/uploads/${userId}/${docId}` }],
      });
      const shareId = `share_${nanoid()}`;
      await SharedLink.create({
        shareId,
        conversationId,
        user: userId,
        messages: [message._id],
      });
      const rejected = new Error('policy rejected');
      const preflight = jest.fn(async () => {
        throw rejected;
      });

      await expect(shareMethods.getSharedMessages(shareId, undefined, { preflight })).rejects.toBe(
        rejected,
      );

      expect(preflight).toHaveBeenCalledTimes(1);
      const saved = await SharedLink.findOne({ shareId }).lean();
      expect(saved?.fileSnapshots).toBeUndefined();
    });

    test('snapshots database-backed text-source files without embedding their text', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      const textId = await createFile(userId, {
        source: 'text',
        filepath: 'mistral_ocr',
        text: 'Extracted text',
      });
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'rag context',
        isCreatedByUser: true,
        files: [{ file_id: textId }],
      });

      const result = await shareMethods.createSharedLink(userId, conversationId);
      const saved = await SharedLink.findOne({ shareId: result.shareId }).lean();
      expect(saved?.fileSnapshots).toHaveLength(1);
      expect(saved?.fileSnapshots?.[0]).toMatchObject({
        file_id: textId,
        source: 'text',
        filepath: 'mistral_ocr',
      });
      expect(saved?.fileSnapshots?.[0]).not.toHaveProperty('text');

      const shared = await shareMethods.getSharedMessages(result.shareId);
      expect(shared?.messages[0].files?.[0]).toMatchObject({
        file_id: textId,
        source: 'text',
        filepath: `/api/share/${result.shareId}/files/${textId}`,
      });
    });

    test('updateSharedLink clears snapshots when snapshotFiles is disabled', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = `conv_${nanoid()}`;
      await seedConversation(userId, conversationId);
      const docId = await createFile(userId);
      await Message.create({
        messageId: `msg_${nanoid()}`,
        conversationId,
        user: userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [{ file_id: docId }],
      });

      const created = await shareMethods.createSharedLink(userId, conversationId);
      let saved = await SharedLink.findOne({ shareId: created.shareId }).lean();
      expect(saved?.fileSnapshots).toHaveLength(1);

      const updated = await shareMethods.updateSharedLink(
        userId,
        created.shareId,
        undefined,
        undefined,
        false,
      );
      saved = await SharedLink.findOne({ shareId: updated.shareId }).lean();
      expect(saved?.fileSnapshots).toBeUndefined();
    });
  });
});
