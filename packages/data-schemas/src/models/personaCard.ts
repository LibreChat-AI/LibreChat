import personaCardSchema from '~/schema/personaCard';

export function createPersonaCardModel(
  mongoose: typeof import('mongoose'),
): import('mongoose').Model<unknown> {
  return mongoose.models.PersonaCard ?? mongoose.model('PersonaCard', personaCardSchema);
}
