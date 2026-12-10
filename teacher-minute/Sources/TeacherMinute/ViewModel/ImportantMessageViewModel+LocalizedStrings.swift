//
//  ImportantMessageViewModel+LocalizedStrings.swift
//  teacher-minute
//
//  The important message's button. Its title and body come from Remote Config
//  already in the user's language.
//

import Foundation

extension ImportantMessageViewModel {
  var okLabel: String { LocalizationSupport.localized("OK") }
  var updateLabel: String { LocalizationSupport.localized("Update") }

  var buttonLabel: String {
    message?.isForced == true ? updateLabel : okLabel
  }
}
