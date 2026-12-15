'use strict';
require('@nomicfoundation/hardhat-ethers');
module.exports = {
  solidity: '0.8.24',
  paths: { sources: './contracts', artifacts: './artifacts', cache: './cache' },
  networks: { localhost: { url: 'http://127.0.0.1:8545' } },
  mocha: { timeout: 120000 },
};
