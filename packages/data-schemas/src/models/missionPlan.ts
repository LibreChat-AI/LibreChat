import missionPlanSchema from '~/schema/missionPlan';

export function createMissionPlanModel(
  mongoose: typeof import('mongoose'),
): import('mongoose').Model<unknown> {
  return mongoose.models.MissionPlan ?? mongoose.model('MissionPlan', missionPlanSchema);
}
