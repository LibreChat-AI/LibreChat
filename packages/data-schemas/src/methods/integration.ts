import type { QueryFilter } from 'mongoose';
import type { IIntegration } from '~/schema/integration';

export interface IntegrationMethods {
  getIntegrationsByUserId(userId: string): Promise<IIntegration[]>;
  getIntegrationById(
    integrationId: string,
    fieldsToSelect?: string | string[] | null,
  ): Promise<IIntegration | null>;
  getIntegrationsByUserIdAndType(userId: string, type: string): Promise<IIntegration[]>;
  createIntegration(data: Partial<IIntegration>): Promise<IIntegration>;
  updateIntegrationById(
    integrationId: string,
    updateData: Partial<IIntegration>,
  ): Promise<IIntegration | null>;
  updateIntegration(
    filter: QueryFilter<IIntegration>,
    updateData: Partial<IIntegration>,
  ): Promise<IIntegration | null>;
  deleteIntegrationById(integrationId: string): Promise<boolean>;
  deleteIntegrationsByUserId(userId: string): Promise<number>;
  findIntegration(filter: QueryFilter<IIntegration>): Promise<IIntegration | null>;
  findExpiredIntegrations(now: number): Promise<IIntegration[]>;
}

/** Factory function that takes mongoose instance and returns the integration methods */
export function createIntegrationMethods(mongoose: typeof import('mongoose')): IntegrationMethods {
  /**
   * Get all integrations for a specific user
   * @param userId - User ID
   * @returns Array of integrations
   */
  async function getIntegrationsByUserId(userId: string): Promise<IIntegration[]> {
    const Integration = mongoose.models.Integration;
    return (await Integration.find({ user: userId })
      .sort({ createdAt: -1 })
      .lean()) as IIntegration[];
  }

  /**
   * Get a single integration by ID
   * @param integrationId - Integration ID
   * @param fieldsToSelect - Optional fields to select
   * @returns Integration document or null
   */
  async function getIntegrationById(
    integrationId: string,
    fieldsToSelect?: string | string[] | null,
  ): Promise<IIntegration | null> {
    const Integration = mongoose.models.Integration;
    const query = Integration.findById(integrationId);
    if (fieldsToSelect) {
      query.select(fieldsToSelect);
    }
    return (await query.lean()) as IIntegration | null;
  }

  /**
   * Get integrations by user ID and type
   * @param userId - User ID
   * @param type - Integration type (e.g., 'gmail', 'google-sheets')
   * @returns Array of integrations
   */
  async function getIntegrationsByUserIdAndType(
    userId: string,
    type: string,
  ): Promise<IIntegration[]> {
    const Integration = mongoose.models.Integration;
    return (await Integration.find({ user: userId, type })
      .sort({ createdAt: -1 })
      .lean()) as IIntegration[];
  }

  /**
   * Create a new integration
   * @param data - Integration data
   * @returns Created integration
   */
  async function createIntegration(data: Partial<IIntegration>): Promise<IIntegration> {
    const Integration = mongoose.models.Integration;
    const integration = await Integration.create(data);
    return integration.toObject() as IIntegration;
  }

  /**
   * Update an integration by ID
   * @param integrationId - Integration ID
   * @param updateData - Data to update
   * @returns Updated integration or null
   */
  async function updateIntegrationById(
    integrationId: string,
    updateData: Partial<IIntegration>,
  ): Promise<IIntegration | null> {
    const Integration = mongoose.models.Integration;
    return (await Integration.findByIdAndUpdate(integrationId, updateData, {
      new: true,
      runValidators: true,
    }).lean()) as IIntegration | null;
  }

  /**
   * Update an integration using a filter
   * @param filter - MongoDB filter query
   * @param updateData - Data to update
   * @returns Updated integration or null
   */
  async function updateIntegration(
    filter: QueryFilter<IIntegration>,
    updateData: Partial<IIntegration>,
  ): Promise<IIntegration | null> {
    const Integration = mongoose.models.Integration;
    return (await Integration.findOneAndUpdate(filter, updateData, {
      new: true,
      runValidators: true,
    }).lean()) as IIntegration | null;
  }

  /**
   * Delete an integration by ID
   * @param integrationId - Integration ID
   * @returns True if deleted, false otherwise
   */
  async function deleteIntegrationById(integrationId: string): Promise<boolean> {
    const Integration = mongoose.models.Integration;
    const result = await Integration.deleteOne({ _id: integrationId });
    return result.deletedCount > 0;
  }

  /**
   * Delete all integrations for a user
   * @param userId - User ID
   * @returns Number of deleted integrations
   */
  async function deleteIntegrationsByUserId(userId: string): Promise<number> {
    const Integration = mongoose.models.Integration;
    const result = await Integration.deleteMany({ user: userId });
    return result.deletedCount || 0;
  }

  /**
   * Find a single integration by filter
   * @param filter - MongoDB filter query
   * @returns Integration or null
   */
  async function findIntegration(filter: QueryFilter<IIntegration>): Promise<IIntegration | null> {
    const Integration = mongoose.models.Integration;
    return (await Integration.findOne(filter).lean()) as IIntegration | null;
  }

  /**
   * Find integrations whose token window has passed and that are not already inactive
   * @param now - Current time in milliseconds; `config.expiresAt` is stored as a timestamp
   * @returns Expired integrations, including their tokens so they can be revoked
   */
  async function findExpiredIntegrations(now: number): Promise<IIntegration[]> {
    const Integration = mongoose.models.Integration;
    return (await Integration.find({
      'config.expiresAt': { $lt: now },
      status: { $ne: 'inactive' },
    }).lean()) as IIntegration[];
  }

  // Return all methods
  return {
    getIntegrationsByUserId,
    getIntegrationById,
    getIntegrationsByUserIdAndType,
    createIntegration,
    updateIntegrationById,
    updateIntegration,
    deleteIntegrationById,
    deleteIntegrationsByUserId,
    findIntegration,
    findExpiredIntegrations,
  };
}
