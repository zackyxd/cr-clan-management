import { EmbedBuilder } from 'discord.js';
import type { ClashApiError } from '../api/CR_API.js';

/** The user-facing message for a failed Clash API call. */
export function clashApiErrorEmbed(error: ClashApiError): EmbedBuilder {
  switch (error.kind) {
    case 'notFound':
      return new EmbedBuilder()
        .setDescription(`❌ This ${error.entity} tag **${error.tag}** does not exist.`)
        .setColor('Red');
    case 'unavailable':
      return new EmbedBuilder()
        .setDescription('🚧 *The API is currently unavailable. Please try again later.*')
        .setColor('Orange');
    case 'auth':
      return new EmbedBuilder().setDescription('🔒 **API Authentication Failed**').setColor('Red');
    case 'schema':
      return new EmbedBuilder()
        .setDescription(
          "⚠️ The Clash Royale API returned data the bot doesn't understand. The developer has been notified via logs.",
        )
        .setColor('Red');
  }
}
