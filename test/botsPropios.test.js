/** Bots propios de los CRMs que pasan: de quién es cada número y dónde están sus fotos y audios. */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const wa = require('../services/waBot');
const { runWithTenant } = require('../tenancy/context');

describe('bots propios', () => {
  it('reconoce la sesión de los tres bots y descarta las de otro CRM', () => {
    assert.deepEqual(['user_22', 'sup_507', 'ger_21'].map(wa.usuarioDeSesion), [22, 507, 21]);
    assert.deepEqual(['goldplan:sup_507', 'crm', '', null, 'user_x', 'sup_5_1'].map(wa.usuarioDeSesion), [null, null, null, null, null, null]);
  });
  it('los archivos del bot propio se piden al bot; una ruta rara no se arma', () => {
    const t = { id: 1, slug: 'x', config: { rubro: 'concesionaria', wa_bot_url: 'https://bot.test/wa-x' } };
    runWithTenant(t, () => {
      const [a, b, c] = wa.conLinks({}, [{ media_url: '/media/1_549.jpg' }, { media_url: '/media/../../etc' }, { media_url: null }]);
      assert.equal(a.media_url, 'https://bot.test/wa-x/media/1_549.jpg');
      assert.equal(b.media_url, '/media/../../etc');
      assert.equal(c.media_url, null);
    });
  });
});
