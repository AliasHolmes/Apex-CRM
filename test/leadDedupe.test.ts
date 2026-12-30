import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildProfileDedupeKeys,
  canonicalLinkedInIdentity,
  hasDuplicateLead,
  hasDuplicateProfile,
  checkHandleNameMismatch,
  isValidLinkedInHandle,
  isSamePersonSlugVariant,
} from '../src/utils/leadDedupe.ts';

test('canonical LinkedIn identity collapses URL presentation variations', () => {
  const expected = 'linkedin:jane-doe-123';
  for (const value of [
    'https://www.linkedin.com/in/Jane-Doe-123/',
    'linkedin.com/in/jane-doe-123?trk=public_profile',
    'HTTP://uk.linkedin.com/in/jane-doe-123/#about',
  ]) {
    assert.equal(canonicalLinkedInIdentity(value), expected);
  }
});

test('only public LinkedIn profile URLs produce a persisted identity', () => {
  assert.equal(canonicalLinkedInIdentity('https://www.linkedin.com/company/acme'), '');
  assert.equal(canonicalLinkedInIdentity('jane-doe-123'), '');
  assert.equal(canonicalLinkedInIdentity('https://linkedin.com/in/jane-doe-124'), 'linkedin:jane-doe-124');
});

test('different LinkedIn profiles do not fall back to a name/company collision', () => {
  const existing = {
    fullName: 'Jane Doe',
    currentCompany: 'Acme',
    contactDetails: { linkedinUrl: 'https://linkedin.com/in/jane-doe-one' },
  };
  const candidate = {
    fullName: 'Jane Doe',
    currentCompany: 'Acme',
    contactDetails: { linkedinUrl: 'https://linkedin.com/in/jane-doe-two' },
  };
  const keys = buildProfileDedupeKeys(existing);
  assert.equal(hasDuplicateProfile(candidate, keys), false);
});

test('buildProfileDedupeKeys extracts keys from both nested profile wrappers and flat lead shapes', () => {
  const nestedLead = {
    id: 'lead-1',
    profile: {
      fullName: 'Alex Vance',
      currentCompany: 'FlowState AI',
      contactDetails: {
        linkedinUrl: 'https://www.linkedin.com/in/alex-vance',
        email: 'alex@flowstate.ai'
      }
    }
  };

  const flatLead = {
    id: 'lead-2',
    fullName: 'Alex Vance',
    currentCompany: 'FlowState AI',
    contactDetails: {
      linkedinUrl: 'https://www.linkedin.com/in/alex-vance',
      email: 'alex@flowstate.ai'
    }
  };

  const directPropsLead = {
    id: 'lead-3',
    name: 'Alex Vance',
    company: 'FlowState AI',
    linkedinUrl: 'https://www.linkedin.com/in/alex-vance',
    email: 'alex@flowstate.ai'
  };

  const nestedKeys = buildProfileDedupeKeys(nestedLead);
  const flatKeys = buildProfileDedupeKeys(flatLead);
  const directKeys = buildProfileDedupeKeys(directPropsLead);

  assert.ok(nestedKeys.has('linkedin:alex-vance'));
  assert.ok(nestedKeys.has('email:alex@flowstate.ai'));
  assert.ok(flatKeys.has('linkedin:alex-vance'));
  assert.ok(flatKeys.has('email:alex@flowstate.ai'));
  assert.ok(directKeys.has('linkedin:alex-vance'));
  assert.ok(directKeys.has('email:alex@flowstate.ai'));

  assert.equal(hasDuplicateProfile(flatLead, nestedKeys), true);
  assert.equal(hasDuplicateProfile(nestedLead, flatKeys), true);
  assert.equal(hasDuplicateProfile(directPropsLead, nestedKeys), true);
});

test('hasDuplicateLead mirrors the server identity rule, B23 exemption included', () => {
  const storedWithLinkedIn = {
    fullName: 'Jane Doe',
    currentCompany: 'Acme, Inc.',
    contactDetails: { linkedinUrl: 'https://linkedin.com/in/jane-doe-one' },
  };

  // Two different LinkedIn people at the same company must never collapse.
  const otherPerson = {
    fullName: 'Jane Doe',
    currentCompany: 'Acme LLC',
    contactDetails: { linkedinUrl: 'https://linkedin.com/in/jane-doe-two' },
  };
  assert.equal(hasDuplicateLead(otherPerson, [storedWithLinkedIn]), false);

  // A candidate with only name + company duplicates a stored lead that has LinkedIn
  // (server rule: name_company is emitted unconditionally, B23 only exempts two
  // conflicting LinkedIn identities).
  const nameOnly = { fullName: 'Jane Doe', currentCompany: 'Acme' };
  assert.equal(hasDuplicateLead(nameOnly, [storedWithLinkedIn]), true);

  // The reverse direction is a duplicate too.
  const storedWithoutLinkedIn = { fullName: 'Jane Doe', currentCompany: 'Acme' };
  assert.equal(hasDuplicateLead(storedWithLinkedIn, [storedWithoutLinkedIn]), true);

  // A shared email is a duplicate regardless of LinkedIn.
  assert.equal(
    hasDuplicateLead(
      { fullName: 'Someone Else', contactDetails: { email: 'jane@acme.com' } },
      [{ contactDetails: { email: 'jane@acme.com' } }],
    ),
    true,
  );

  // A name_domain-only collision is NOT a duplicate: the server never persists that key,
  // so the client must not discard the prospect.
  assert.equal(
    hasDuplicateLead(
      { fullName: 'Jane Doe', currentCompany: 'Acme', contactDetails: { website: 'https://shared-domain.com' } },
      [{ fullName: 'Jane Doe', currentCompany: 'Globex', contactDetails: { website: 'https://shared-domain.com' } }],
    ),
    false,
  );
});

test('checkHandleNameMismatch flags obvious multi-word name discrepancies without rejecting vanity handles', () => {
  const mismatchCase = checkHandleNameMismatch('Ben Brock', 'https://linkedin.com/in/josh-catacutan-a15b911b6');
  assert.equal(mismatchCase.mismatch, true);
  assert.match(mismatchCase.reason || '', /does not match extracted name/i);

  const matchCase = checkHandleNameMismatch('John Doe', 'https://linkedin.com/in/john-doe-12345');
  assert.equal(matchCase.mismatch, false);

  const vanityCase = checkHandleNameMismatch('Ben Brock', 'https://linkedin.com/in/brkdigital');
  assert.equal(vanityCase.mismatch, false);

  const singleWordCase = checkHandleNameMismatch('Eli Rivera', 'https://linkedin.com/in/elirivera1');
  assert.equal(singleWordCase.mismatch, false);
});

test('isValidLinkedInHandle rejects website domain extensions and accepts valid personal handles', () => {
  assert.equal(isValidLinkedInHandle('humanintheloopservices.com'), false);
  assert.equal(isValidLinkedInHandle('marketing-agency.io'), false);
  assert.equal(isValidLinkedInHandle('startup.ai'), false);
  assert.equal(isValidLinkedInHandle('consulting.co'), false);
  assert.equal(isValidLinkedInHandle('john-doe'), true);
  assert.equal(isValidLinkedInHandle('davidvineyard'), true);
  assert.equal(isValidLinkedInHandle('jason_riggs_123'), true);
});

test('isSamePersonSlugVariant and hasDuplicateLead merge slug variants without false-merging unrelated people', () => {
  assert.equal(
    isSamePersonSlugVariant(
      'Craig Edwards',
      'BEAM Automation',
      'linkedin:craigedwards74',
      'linkedin:craigedwardsaus',
    ),
    true,
  );
  assert.equal(
    hasDuplicateLead(
      {
        fullName: 'Craig Edwards',
        currentCompany: 'BEAM Automation',
        contactDetails: { linkedinUrl: 'https://www.linkedin.com/in/craigedwardsaus' },
      },
      [
        {
          fullName: 'Craig Edwards',
          currentCompany: 'BEAM Automation',
          contactDetails: { linkedinUrl: 'https://www.linkedin.com/in/craigedwards74' },
        },
      ],
    ),
    true,
  );

  assert.equal(
    isSamePersonSlugVariant(
      'Atiya Dwyer',
      'AMD Ai Solutions',
      'linkedin:atiya-dwyer',
      'linkedin:atiya-dwyer-8152a114',
    ),
    true,
  );

  // Distinct people / unrelated slugs remain separate
  assert.equal(
    isSamePersonSlugVariant(
      'Rakesh Patel',
      'Space O Technologies',
      'linkedin:spaceoinfocom',
      'linkedin:rakesh-patel-0b8475b6',
    ),
    false,
  );
  // Generic company names never trigger secondary slug-variant merge
  assert.equal(
    isSamePersonSlugVariant(
      'John Smith',
      'AI Automation Agency',
      'linkedin:john-smith',
      'linkedin:john-smith-123456',
    ),
    false,
  );
  // Single-initial names never trigger secondary merge
  assert.equal(
    isSamePersonSlugVariant(
      'Jeff K.',
      'NexMind AI Studio',
      'linkedin:jeff-k',
      'linkedin:jeff-k-39b073179',
    ),
    false,
  );
});


