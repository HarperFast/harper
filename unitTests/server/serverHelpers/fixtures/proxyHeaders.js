'use strict';

// PROXY protocol headers as a fronting proxy (symphony) sends them, and test-only certificates to forward in them.

// Pre-baked test-only certs (100-year validity): a client cert signed by a CA,
// so chain synthesis has a real leaf→issuer relationship to reconstruct.
const CLIENT_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIDFDCCAfygAwIBAgIJALgG+U05lYmQMA0GCSqGSIb3DQEBCwUAMDUxHjAcBgNV
BAMMFUhhcnBlciBUZXN0IENsaWVudCBDQTETMBEGA1UECgwKSGFycGVyVGVzdDAg
Fw0yNjA3MTgwMjQzNDBaGA8yMTI2MDYyNDAyNDM0MFowKzEUMBIGA1UEAwwLdGVz
dC1jbGllbnQxEzARBgNVBAoMCkhhcnBlclRlc3QwggEiMA0GCSqGSIb3DQEBAQUA
A4IBDwAwggEKAoIBAQDh/ml4nQ1INahgO/Bu10VP3p26p2R6XUrpHfTEGH6oR+5B
ka4OiFOtbqFr6j0Qpb8NqVVlcmycdQan2FO3AwAsHVPpJNo+9dE8tkHo9tK09SBK
DEUIsHeA/ZFwJ3PTp2qrr2NbzTdI0K9906IlFbI5Zaarmhq2JxNtBeqT3yX2jemV
Nge+cryUCHaKHTIFJfX21sRUT9oB9EKmFpHiSXTMeD6zvNcbzs1v0cG/FAGcw3pn
nGgTN6UGojtemajaNGIMqF7BPLdC3Exb08SFBoz/m3pNLw1LPxZiIndLwgopz9xW
2VgJKuUf03+pTAl892H8W/8/EK4rnfbQffosxV5dAgMBAAGjLzAtMAkGA1UdEwQC
MAAwCwYDVR0PBAQDAgWgMBMGA1UdJQQMMAoGCCsGAQUFBwMCMA0GCSqGSIb3DQEB
CwUAA4IBAQArp/g+KgRARDgZR1EbHqyLkhqKytyUEp4/bQbhjIhkUlpOhp/QXIdM
Z7DrWc6toXIPeu4fdI/HdCmTpWVIn6OmaLNCPMnaAB/gPgHC211WLhLlq/Jt/dat
C259VA1TJ18/LPdop8tcQ/RSdPmYdnaK/0SHbfNP/YcpF8QJ1t06AEQQjyHanMah
Kc/rR8IJW6jEgADimiMCrn42QjBSD8F6QPRTVkz2r8c5ZMbC0Br8C/v2ecbZAoP+
VISGVAhod3m5uABrxxAyzSKLCVlfIEw79tObe47308TnSIDkODi8X5Yaujr1561i
zn6KRjoqADdAWEoReJysyWWFkmIeiyy9
-----END CERTIFICATE-----`;

const CA_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIDDzCCAfegAwIBAgIJAJWSH6HtLVvDMA0GCSqGSIb3DQEBCwUAMDUxHjAcBgNV
BAMMFUhhcnBlciBUZXN0IENsaWVudCBDQTETMBEGA1UECgwKSGFycGVyVGVzdDAg
Fw0yNjA3MTgwMjQzNDBaGA8yMTI2MDYyNDAyNDM0MFowNTEeMBwGA1UEAwwVSGFy
cGVyIFRlc3QgQ2xpZW50IENBMRMwEQYDVQQKDApIYXJwZXJUZXN0MIIBIjANBgkq
hkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA4y4wMOukflN5rGh8zcNrFEt3/6NANzaW
GYtDVjT+ZHy+NDQfq0krzqYty5s6VtyC80TWtkhI8+WLPHvx+m2YqaOJOQyyhqjg
bJLLZPCfRaJjgR7DJDVv6EfUMcXwIg3Hy0V/O8UGqeJpn48msnB8agognXIyrOMA
ZprxkGVJlIcveTKQYMXFfn8N28GLhzTJt9nWqHYCPYp6hebf+hE/AM04W/5NJC+I
hXRY3I01EX4KJdAJ1PRwCex1G5t4D0qTDWqIicg+WsRo+AF28cClYEguY4ggJjge
OerXIFDlQOPUiFmLa0Q+ikf71ue6MeAJ9fJkj9AySEgwmnI9VbbpXQIDAQABoyAw
HjAPBgNVHRMBAf8EBTADAQH/MAsGA1UdDwQEAwIBBjANBgkqhkiG9w0BAQsFAAOC
AQEA00lObQ8FsON5I0vjoWOBxly9BGexj9oAty5vX2fu3j8feErfK6eaBSfxp2EV
/p9l9JGMKTSmBF+yGgtvILuNwaEg898MAls2fba3sL2EDm3vDh1HXug5igwr1yY7
nPt1Dt6//JLDf+vyUOsd2h3tdVZSRqHL3cWJFUyYRUByqc2LXRDoS70XRge2f4yk
hY2Za8FKb9gvArIZXwo53F97dcaKs5q2WfJ04fW1EodijTBVT370D+7V7OA0/1bM
ZyLmcxbrcUgdifXN1Rp0g8tHcsk0WF+NYkm4QrV+ICkyFCCxomLLoQceSOBL0joV
CMyAbIViTAqV3TM3i0Jh3caQ5A==
-----END CERTIFICATE-----`;

function pemToDer(pem) {
	return Buffer.from(pem.replace(/-----(BEGIN|END) CERTIFICATE-----|\s/g, ''), 'base64');
}
const CLIENT_DER = pemToDer(CLIENT_CERT_PEM);
const CA_DER = pemToDer(CA_CERT_PEM);

// ─── PROXY v2 header builder (what a fronting proxy like symphony emits) ──────

const PP2_SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);

function tlv(type, value) {
	const header = Buffer.alloc(3);
	header[0] = type;
	header.writeUInt16BE(value.length, 1);
	return Buffer.concat([header, value]);
}

function sslTlv({ certPresented = true, verify = 0, clientSsl = true } = {}) {
	const value = Buffer.alloc(5);
	value[0] = (clientSsl ? 0x01 : 0) | (certPresented ? 0x02 : 0); // PP2_CLIENT_SSL | PP2_CLIENT_CERT_CONN
	value.writeUInt32BE(verify, 1);
	return tlv(0x20, value);
}

function buildV2Header({ family = 0x11, command = 0x01, srcIp = [1, 2, 3, 4], srcPort = 1111, tlvs = [] } = {}) {
	let addresses;
	if (family === 0x11) {
		addresses = Buffer.alloc(12);
		Buffer.from(srcIp).copy(addresses, 0);
		Buffer.from([127, 0, 0, 1]).copy(addresses, 4);
		addresses.writeUInt16BE(srcPort, 8);
	} else if (family === 0x21) {
		addresses = Buffer.alloc(36);
		Buffer.from(srcIp).copy(addresses, 0);
		addresses.writeUInt16BE(srcPort, 32);
	} else {
		addresses = Buffer.alloc(0);
	}
	const tlvBlock = Buffer.concat(tlvs);
	const header = Buffer.alloc(16);
	PP2_SIGNATURE.copy(header, 0);
	header[12] = 0x20 | command;
	header[13] = family;
	header.writeUInt16BE(addresses.length + tlvBlock.length, 14);
	return Buffer.concat([header, addresses, tlvBlock]);
}

module.exports = { CLIENT_CERT_PEM, CA_CERT_PEM, CLIENT_DER, CA_DER, tlv, sslTlv, buildV2Header };
