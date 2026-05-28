import {
	CREDENTIAL_RESOLUTION_FAILED_CODE,
	type CredentialResolutionFailedMeta,
} from '@n8n/api-types';
import type { Project, User } from '@n8n/db';
import { SharedCredentialsRepository } from '@n8n/db';
import { Service } from '@n8n/di';
import { In } from '@n8n/typeorm';

import { CredentialTypes } from '@/credential-types';
import { CredentialsFinderService } from '@/credentials/credentials-finder.service';
import { ResponseError } from '@/errors/response-errors/abstract/response.error';
import { BadRequestError } from '@/errors/response-errors/bad-request.error';

import type {
	CredentialMatchingMode,
	CredentialMissingMode,
	CredentialResolutionFailure,
	CredentialResolution,
	ImportPreflight,
	PreparedWorkflow,
} from '../../n8n-packages.types';
import type { ManifestCredentialRequirement } from '../../spec/manifest.schema';

const READ_SCOPE = ['credential:read'] as const;

export class CredentialResolutionFailedError extends ResponseError {
	constructor(
		message: string,
		readonly meta: CredentialResolutionFailedMeta,
	) {
		super(message, 422);
		this.name = 'CredentialResolutionFailedError';
	}
}

@Service()
export class CredentialResolutionService {
	constructor(
		private readonly credentialsFinderService: CredentialsFinderService,
		private readonly sharedCredentialsRepository: SharedCredentialsRepository,
		private readonly credentialTypes: CredentialTypes,
	) {}

	async validateCredentialReferences(
		manifestCredentials: ManifestCredentialRequirement[] | undefined,
		mode: CredentialMatchingMode,
		targetProject: Project,
		user: User,
	): Promise<CredentialResolution> {
		if (mode !== 'id-only') {
			throw new BadRequestError(`Unsupported credential matching mode: ${mode as string}`);
		}

		const references = (manifestCredentials ?? []).filter((reference) =>
			this.credentialTypes.recognizes(reference.type),
		);

		const resolvedIds = await this.resolveIdOnlyBatch(
			references.map((reference) => reference.id),
			targetProject,
			user,
		);

		const matched = references
			.filter((reference) => resolvedIds.has(reference.id))
			.map((reference) => ({ sourceId: reference.id, targetId: reference.id }));

		const unknownTypeFailures = (manifestCredentials ?? [])
			.filter((reference) => !this.credentialTypes.recognizes(reference.type))
			.map((reference) => this.toFailure('unknown_type', reference));
		const notFoundFailures = references
			.filter((reference) => !resolvedIds.has(reference.id))
			.map((reference) => this.toFailure('not_found', reference));

		return { matched, failures: [...unknownTypeFailures, ...notFoundFailures] };
	}

	async resolveForImport(
		prepared: PreparedWorkflow[],
		manifestCredentials: ManifestCredentialRequirement[] | undefined,
		matchingMode: CredentialMatchingMode,
		missingMode: CredentialMissingMode,
		targetProject: Project,
		user: User,
	): Promise<ImportPreflight> {
		const credentialResolution = await this.validateCredentialReferences(
			manifestCredentials,
			matchingMode,
			targetProject,
			user,
		);
		this.assertNoFailures(credentialResolution, missingMode);
		return { prepared, credentialResolution };
	}

	assertNoFailures(plan: CredentialResolution, missingMode: CredentialMissingMode): void {
		if (missingMode !== 'must-preexist') {
			throw new BadRequestError(`Unsupported credential missing mode: ${missingMode as string}`);
		}

		if (plan.failures.length === 0) {
			return;
		}

		const count = plan.failures.length;
		const message =
			count === 1
				? '1 credential reference could not be resolved.'
				: `${count} credential references could not be resolved.`;

		throw new CredentialResolutionFailedError(message, {
			code: CREDENTIAL_RESOLUTION_FAILED_CODE,
			failures: plan.failures,
		});
	}

	private toFailure(
		kind: CredentialResolutionFailure['kind'],
		reference: ManifestCredentialRequirement,
	): CredentialResolutionFailure {
		return {
			kind,
			sourceId: reference.id,
			sourceName: reference.name,
			sourceType: reference.type,
			usedByWorkflows: [...reference.usedByWorkflows].sort(),
		};
	}

	private async resolveIdOnlyBatch(
		sourceIds: string[],
		targetProject: Project,
		user: User,
	): Promise<Set<string>> {
		const uniqueIds = [...new Set(sourceIds)];
		if (uniqueIds.length === 0) {
			return new Set();
		}

		const ownedInTarget = await this.sharedCredentialsRepository.find({
			where: {
				credentialsId: In(uniqueIds),
				role: 'credential:owner',
				projectId: targetProject.id,
			},
			select: { credentialsId: true },
		});
		const ownedSet = new Set(ownedInTarget.map((row) => row.credentialsId));

		const matches = await Promise.all(
			uniqueIds.map(async (id) => {
				const credential = await this.credentialsFinderService.findCredentialForUser(id, user, [
					...READ_SCOPE,
				]);
				if (!credential) {
					return false;
				}

				return ownedSet.has(id) || credential.isGlobal;
			}),
		);

		return new Set(uniqueIds.filter((_, index) => matches[index]));
	}
}
