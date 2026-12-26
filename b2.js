// Backblaze B2 storage, used by index.js, migrate-to-b2.js and seed.js.
// B2 speaks the same language as Amazon S3, so we use Amazon's library.
//
// The files are private. A row stores "b2:<file name>" as its fileUrl, and the
// backend turns that into a temporary link each time a song is played.
const crypto = require('crypto')
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3')
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner')

const PREFIX = 'b2:'
const LINK_SECONDS = 24 * 60 * 60   // links work for one day

let client = null

// Created on first use, so the backend still starts if the keys are missing.
function getClient() {
    if (client) return client

    for (const name of ['B2_ENDPOINT', 'B2_KEY_ID', 'B2_APP_KEY', 'B2_BUCKET']) {
        if (!process.env[name]) throw new Error(`Missing ${name}`)
    }
    // looks like s3.us-east-005.backblazeb2.com
    const host = process.env.B2_ENDPOINT.replace(/^https?:\/\//, '').replace(/\/+$/, '')

    client = new S3Client({
        endpoint: `https://${host}`,
        region: host.split('.')[1],
        forcePathStyle: true,
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        credentials: {
            accessKeyId: process.env.B2_KEY_ID,
            secretAccessKey: process.env.B2_APP_KEY
        }
    })
    return client
}

const isOnB2 = fileUrl => fileUrl.startsWith(PREFIX)

// Uploads a file and returns the value to store in the row.
// B2 checks the MD5 and refuses the file if anything was lost on the way.
async function uploadToB2(name, buffer, contentType) {
    await getClient().send(new PutObjectCommand({
        Bucket: process.env.B2_BUCKET,
        Key: name,
        Body: buffer,
        ContentType: contentType,
        ContentMD5: crypto.createHash('md5').update(buffer).digest('base64')
    }))
    return PREFIX + name
}

// Turns a row's fileUrl into a link the app can play. Other links pass through.
async function playableUrl(fileUrl) {
    if (!isOnB2(fileUrl)) return fileUrl

    const command = new GetObjectCommand({
        Bucket: process.env.B2_BUCKET,
        Key: fileUrl.slice(PREFIX.length)
    })
    return getSignedUrl(getClient(), command, { expiresIn: LINK_SECONDS })
}

module.exports = { uploadToB2, playableUrl, isOnB2 }