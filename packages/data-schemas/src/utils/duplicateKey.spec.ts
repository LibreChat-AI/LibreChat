import { duplicateKeyFields } from './duplicateKey';

const amazon = (index: string) => ({
  code: 11000,
  message: `E11000 duplicate key error collection: rows index: ${index}`,
});

describe('duplicateKeyFields', () => {
  it('reads the fields MongoDB sends, in the order of the index', () => {
    const error = {
      code: 11000,
      keyPattern: { user: 1, 'origin.place': -1 },
      message:
        'E11000 duplicate key error collection: app.rows index: other_1 dup key: { other: 1 }',
    };
    expect(duplicateKeyFields(error)).toEqual(['user', 'origin.place']);
  });

  it.each([
    ['user_1_slot_1', ['user', 'slot']],
    [
      'user_1_origin.conversationId_1_origin.place_-1',
      ['user', 'origin.conversationId', 'origin.place'],
    ],
    ['client_request_1', ['client_request']],
    ['_id_', ['_id']],
    ['user_1_agentId_1_made', []],
    ['occurrence', []],
  ])('reads them from the index name %s, all Amazon DocumentDB sends', (index, fields) => {
    expect(duplicateKeyFields(amazon(index))).toEqual(fields);
  });

  it('knows the fields of an index with a chosen name from the caller', () => {
    const named = [{ name: 'occurrence', fields: ['scheduledFor', 'scheduleId'] }];
    expect(duplicateKeyFields(amazon('occurrence'), named)).toEqual(['scheduledFor', 'scheduleId']);
  });

  it('reads the name in front of the clashing values', () => {
    const error = {
      code: 11000,
      errmsg:
        'E11000 duplicate key error collection: app.rows index: slug_1 dup key: { slug: "a" }',
    };
    expect(duplicateKeyFields(error)).toEqual(['slug']);
  });

  it('gives no fields for a duplicate that names no index, and null for anything else', () => {
    expect(duplicateKeyFields({ code: 11000 })).toEqual([]);
    expect(duplicateKeyFields({ code: 112, keyPattern: { user: 1 } })).toBeNull();
    expect(duplicateKeyFields(new Error('index: user_1'))).toBeNull();
    expect(duplicateKeyFields(null)).toBeNull();
  });
});
