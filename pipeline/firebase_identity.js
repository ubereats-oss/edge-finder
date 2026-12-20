'use strict';

// O agendador local usa o login ADC do Windows. A cópia de nuvem mantém
// a identidade que recebe do executor e nunca usa o login pessoal.
const projectId = 'odds-app-edge';

function hasCredentials() {
  return process.env.GITHUB_ACTIONS !== 'true' || !!process.env.FIREBASE_SERVICE_ACCOUNT;
}

function options(admin) {
  if (process.env.GITHUB_ACTIONS === 'true') {
    const account = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (account.project_id !== projectId) throw new Error('Projeto Firebase divergente.');
    return {projectId, credential: admin.credential.cert(account)};
  }
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    throw new Error('Use gcloud auth application-default login sem arquivo de chave.');
  }
  return {projectId, credential: admin.credential.applicationDefault()};
}

module.exports = {options, hasCredentials, projectId};
