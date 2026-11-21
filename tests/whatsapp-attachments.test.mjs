import test from "node:test";
import assert from "node:assert/strict";
import { parseInboundWebhookPayload } from "../backend/lib/whatsapp.server.ts";

test.describe("ALL WHATSAPP ATTACHMENT TYPES PARSING & CRM VIEWER SUITE", () => {
  test("1. Parses Image attachment with mediaId, mimeType, and caption", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: "wamid.img_test_123",
                    from: "917018490629",
                    timestamp: "1732200000",
                    type: "image",
                    image: {
                      id: "media_img_999",
                      mime_type: "image/jpeg",
                      caption: "Photo of honey jar packing",
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const { messages } = parseInboundWebhookPayload(payload);
    assert.equal(messages.length, 1);
    const m = messages[0];
    assert.equal(m.type, "image");
    assert.equal(m.mediaId, "media_img_999");
    assert.equal(m.mimeType, "image/jpeg");
    assert.equal(m.text, "Photo of honey jar packing");
  });

  test("2. Parses Sticker attachment with mediaId and sticker mimeType", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: "wamid.sticker_test_123",
                    from: "917018490629",
                    timestamp: "1732200000",
                    type: "sticker",
                    sticker: {
                      id: "media_sticker_555",
                      mime_type: "image/webp",
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const { messages } = parseInboundWebhookPayload(payload);
    assert.equal(messages.length, 1);
    const m = messages[0];
    assert.equal(m.type, "sticker");
    assert.equal(m.mediaId, "media_sticker_555");
    assert.equal(m.mimeType, "image/webp");
    assert.equal(m.text, "[Sticker]");
  });

  test("3. Parses Video attachment with mediaId, mimeType, and caption", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: "wamid.vid_test_123",
                    from: "917018490629",
                    timestamp: "1732200000",
                    type: "video",
                    video: {
                      id: "media_vid_444",
                      mime_type: "video/mp4",
                      caption: "Ghee unboxing video",
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const { messages } = parseInboundWebhookPayload(payload);
    assert.equal(messages.length, 1);
    const m = messages[0];
    assert.equal(m.type, "video");
    assert.equal(m.mediaId, "media_vid_444");
    assert.equal(m.mimeType, "video/mp4");
    assert.equal(m.text, "Ghee unboxing video");
  });

  test("4. Parses Voice Note & Audio attachments", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: "wamid.voice_test_123",
                    from: "917018490629",
                    timestamp: "1732200000",
                    type: "voice",
                    voice: {
                      id: "media_voice_333",
                      mime_type: "audio/ogg; codecs=opus",
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const { messages } = parseInboundWebhookPayload(payload);
    assert.equal(messages.length, 1);
    const m = messages[0];
    assert.equal(m.type, "voice");
    assert.equal(m.mediaId, "media_voice_333");
    assert.equal(m.mimeType, "audio/ogg; codecs=opus");
    assert.equal(m.text, "[Voice Note / Audio]");
  });

  test("5. Parses Document attachment with filename and mimeType (PDF / Spreadsheet / Doc)", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: "wamid.doc_test_123",
                    from: "917018490629",
                    timestamp: "1732200000",
                    type: "document",
                    document: {
                      id: "media_doc_222",
                      filename: "Prajnaa_Invoice_ORD-4027.pdf",
                      mime_type: "application/pdf",
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const { messages } = parseInboundWebhookPayload(payload);
    assert.equal(messages.length, 1);
    const m = messages[0];
    assert.equal(m.type, "document");
    assert.equal(m.mediaId, "media_doc_222");
    assert.equal(m.filename, "Prajnaa_Invoice_ORD-4027.pdf");
    assert.equal(m.mimeType, "application/pdf");
    assert.equal(m.text, "Prajnaa_Invoice_ORD-4027.pdf");
  });

  test("6. Parses Location attachment with latitude, longitude, and address", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: "wamid.loc_test_123",
                    from: "917018490629",
                    timestamp: "1732200000",
                    type: "location",
                    location: {
                      latitude: 30.9045,
                      longitude: 77.0967,
                      name: "Prajnaa Market & Organic Farms",
                      address: "Seva Niketan, Ward No.2, Near ITI, Solan, Himachal Pradesh 173212",
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const { messages } = parseInboundWebhookPayload(payload);
    assert.equal(messages.length, 1);
    const m = messages[0];
    assert.equal(m.type, "location");
    assert.ok(m.location);
    assert.equal(m.location.latitude, 30.9045);
    assert.equal(m.location.longitude, 77.0967);
    assert.equal(m.location.name, "Prajnaa Market & Organic Farms");
  });

  test("7. Parses Contacts vCard attachment", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: "wamid.contact_test_123",
                    from: "917018490629",
                    timestamp: "1732200000",
                    type: "contacts",
                    contacts: [
                      {
                        name: {
                          formatted_name: "Rajat Katnoria",
                          first_name: "Rajat",
                          last_name: "Katnoria",
                        },
                        phones: [
                          {
                            phone: "+91 70184 90629",
                            type: "CELL",
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const { messages } = parseInboundWebhookPayload(payload);
    assert.equal(messages.length, 1);
    const m = messages[0];
    assert.equal(m.type, "contacts");
    assert.ok(Array.isArray(m.contacts));
    assert.equal(m.contacts[0].name.formatted_name, "Rajat Katnoria");
    assert.equal(m.contacts[0].phones[0].phone, "+91 70184 90629");
  });
});
